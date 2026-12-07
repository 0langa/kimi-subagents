import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { copyFile, lstat, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { gitHead, gitOutput, isGitRepository, normalizeRelative } from "./git.js";
import { runFile, runFileBytes } from "./process.js";

const MAX_BYTES = 1024 ** 3;
const MAX_FILES = 100_000;
const DISPOSABLE = new Set(["node_modules", ".venv", "venv", "dist", "build", "target", ".cache", ".pytest_cache", ".mypy_cache", ".ruff_cache", "coverage"]);

export interface RecoveryManifest {
  jobId: string;
  workspace: string;
  createdAt: string;
  git: boolean;
  baselineHead?: string;
  baselineStatus?: string;
  copied: string[];
  /** Paths that did not exist at the checkpoint. Restore deletes these. */
  absent: string[];
  bytes: number;
  files: number;
}

interface RestoreStep { relative: string; target: string; remove?: true; stored?: string; content?: Buffer }

export function assertCheckpointLimits(files: number, bytes: number): void {
  if (files > MAX_FILES || bytes > MAX_BYTES) {
    throw new Error("Recovery checkpoint exceeds 100,000 files or 1 GiB; job refused");
  }
}

function disposable(relative: string): boolean {
  return relative.split(/[\\/]/).some((segment) => DISPOSABLE.has(segment.toLowerCase()));
}

async function walk(root: string, current = root): Promise<string[]> {
  const output: string[] = [];
  for (const entry of await readdir(current, { withFileTypes: true })) {
    const full = path.join(current, entry.name);
    const relative = path.relative(root, full);
    if (disposable(relative) || entry.name === ".git") continue;
    if (entry.isDirectory()) output.push(...await walk(root, full));
    else if (entry.isFile()) output.push(relative);
  }
  return output;
}

// With -z a rename or copy is two entries: "XY new", then the bare old path.
function parseStatusPaths(raw: string): string[] {
  const entries = raw.split("\0").filter(Boolean);
  const paths: string[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    paths.push(entry.slice(3));
    if (/[RC]/.test(entry.slice(0, 2))) {
      index += 1;
      if (entries[index]) paths.push(entries[index]!);
    }
  }
  return paths;
}

async function lstatOrUndefined(target: string): Promise<Stats | undefined> {
  try {
    return await lstat(target);
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
}

// "./" resolves against the workspace, which may be a repository subdirectory.
function baselineSpec(manifest: RecoveryManifest, relative: string): string {
  return `${manifest.baselineHead}:./${relative}`;
}

async function inBaselineCommit(manifest: RecoveryManifest, relative: string): Promise<boolean> {
  if (!manifest.git || !manifest.baselineHead) return false;
  try {
    return (await gitOutput(manifest.workspace, ["cat-file", "-t", baselineSpec(manifest, relative)])).trim() === "blob";
  } catch {
    return false;
  }
}

async function assertRealParentInside(workspace: string, target: string, relative: string): Promise<void> {
  try {
    normalizeRelative(await realpath(workspace), await realpath(path.dirname(target)));
  } catch (error) {
    throw new Error(`Refusing to remove a path that resolves outside the workspace: ${relative}`, { cause: error });
  }
}

async function copyCandidate(workspace: string, recoveryRoot: string, relative: string, manifest: RecoveryManifest): Promise<void> {
  if (disposable(relative)) return;
  const source = path.resolve(workspace, relative);
  normalizeRelative(workspace, source);
  // Only a path that is really missing counts as absent: an unreadable one exists.
  const info = await lstatOrUndefined(source);
  if (!info) { manifest.absent.push(relative.replaceAll("\\", "/")); return; }
  if (!info.isFile()) return;
  manifest.files += 1;
  manifest.bytes += info.size;
  assertCheckpointLimits(manifest.files, manifest.bytes);
  const normalized = relative.replaceAll("\\", "/");
  const destination = path.join(recoveryRoot, "files", ...normalized.split("/"));
  await mkdir(path.dirname(destination), { recursive: true });
  await copyFile(source, destination);
  if (!manifest.copied.includes(normalized)) manifest.copied.push(normalized);
}

export class RecoveryManager {
  private backups: Promise<void> = Promise.resolve();

  constructor(private readonly recoveryBase: string) {}

  private root(jobId: string): string { return path.join(this.recoveryBase, jobId); }
  private manifestPath(jobId: string): string { return path.join(this.root(jobId), "manifest.json"); }

  async create(jobId: string, workspace: string): Promise<RecoveryManifest> {
    const root = this.root(jobId);
    await mkdir(root, { recursive: true });
    const git = await isGitRepository(workspace);
    const manifest: RecoveryManifest = { jobId, workspace: path.resolve(workspace), createdAt: new Date().toISOString(), git, copied: [], absent: [], bytes: 0, files: 0 };
    try {
      let candidates: string[] = [];
      if (git) {
        manifest.baselineHead = await gitHead(workspace);
        manifest.baselineStatus = await gitOutput(workspace, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."]);
        // Status paths are relative to the repository root, not to the workspace.
        const prefix = (await gitOutput(workspace, ["rev-parse", "--show-prefix"])).replace(/\r?\n$/, "");
        candidates.push(...parseStatusPaths(manifest.baselineStatus).filter((entry) => entry.startsWith(prefix)).map((entry) => entry.slice(prefix.length)));
        const ignored = await gitOutput(workspace, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"]);
        candidates.push(...ignored.split("\0").filter(Boolean));
        if (manifest.baselineHead) {
          const bundle = path.join(root, "repository.bundle");
          await runFile("git", ["-C", workspace, "bundle", "create", bundle, "--all"], undefined, 120_000);
          const bundleSize = (await stat(bundle)).size;
          manifest.bytes += bundleSize;
          assertCheckpointLimits(manifest.files, manifest.bytes);
        }
      } else {
        candidates = await walk(workspace);
      }
      for (const relative of [...new Set(candidates)]) await copyCandidate(workspace, root, relative, manifest);
      await writeFile(this.manifestPath(jobId), `${JSON.stringify(manifest, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      return manifest;
    } catch (error) {
      await rm(root, { recursive: true, force: true });
      throw error;
    }
  }

  async load(jobId: string): Promise<RecoveryManifest> {
    return JSON.parse(await readFile(this.manifestPath(jobId), "utf8")) as RecoveryManifest;
  }

  // Kimi can request several writes at once; unserialised, each would overwrite
  // the manifest entries of the others.
  async backupBeforeWrite(jobId: string, targets: string[]): Promise<void> {
    const next = this.backups.catch(() => undefined).then(() => this.backupNow(jobId, targets));
    this.backups = next;
    return next;
  }

  private async backupNow(jobId: string, targets: string[]): Promise<void> {
    if (targets.length === 0) return;
    let manifest: RecoveryManifest;
    try { manifest = await this.load(jobId); } catch { return; }
    let touched = false;
    for (const target of targets) {
      const absolute = path.isAbsolute(target) ? target : path.resolve(manifest.workspace, target);
      let relative: string;
      try { relative = normalizeRelative(manifest.workspace, absolute); } catch { continue; }
      if (relative === "." || manifest.copied.includes(relative) || manifest.absent.includes(relative)) continue;
      // Missing now but committed at the baseline: the job moved or deleted it
      // earlier. It is not a new file, and the commit holds its content.
      if (!(await lstatOrUndefined(absolute)) && await inBaselineCommit(manifest, relative)) continue;
      await copyCandidate(manifest.workspace, this.root(jobId), relative, manifest);
      touched = true;
    }
    if (touched) await writeFile(this.manifestPath(jobId), `${JSON.stringify(manifest, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  }

  // Everything that can be refused is refused here, before any file changes.
  private async planRestore(manifest: RecoveryManifest, relative: string): Promise<RestoreStep> {
    const target = path.resolve(manifest.workspace, relative);
    const current = await lstatOrUndefined(target);
    if (manifest.copied.includes(relative)) {
      const stored = path.join(this.root(manifest.jobId), "files", ...relative.split("/"));
      if (!(await lstatOrUndefined(stored))) throw new Error(`Checkpoint copy is missing: ${relative}`);
      if (current?.isDirectory()) throw new Error(`Path is now a directory: ${relative}`);
      return { relative, target, stored };
    }
    if (manifest.absent.includes(relative)) {
      if (current?.isDirectory()) throw new Error(`Path is now a directory: ${relative}`);
      if (current) await assertRealParentInside(manifest.workspace, target, relative);
      return { relative, target, remove: true };
    }
    if (!(await inBaselineCommit(manifest, relative))) throw new Error(`Path was not checkpointed: ${relative}`);
    if (current?.isDirectory()) throw new Error(`Path is now a directory: ${relative}`);
    // --filters yields what a checkout would write (line endings, Git LFS).
    const content = await runFileBytes("git", ["-C", manifest.workspace, "cat-file", "--filters", baselineSpec(manifest, relative)], MAX_BYTES, 60_000);
    return { relative, target, content };
  }

  // Paths the job created are removed; all others get their checkpointed content back.
  async restore(jobId: string, paths: string[], confirmation: string): Promise<string[]> {
    if (confirmation !== `RESTORE ${jobId}`) throw new Error(`Explicit confirmation required: RESTORE ${jobId}`);
    const manifest = await this.load(jobId);
    const requested = [...new Set(paths.map((entry) => normalizeRelative(manifest.workspace, path.resolve(manifest.workspace, entry))))];
    const steps: RestoreStep[] = [];
    for (const relative of requested) steps.push(await this.planRestore(manifest, relative));

    const failures: string[] = [];
    // Removals go first: a created file can sit where a restored directory belongs.
    for (const step of [...steps.filter((entry) => entry.remove), ...steps.filter((entry) => !entry.remove)]) {
      try {
        if (step.remove) {
          await rm(step.target, { force: true });
          continue;
        }
        await mkdir(path.dirname(step.target), { recursive: true });
        if (step.stored) await copyFile(step.stored, step.target);
        else await writeFile(step.target, step.content!);
      } catch (error) {
        // A locked file must not keep the remaining paths from being restored.
        failures.push(`${step.relative} (${(error as NodeJS.ErrnoException).code ?? String(error)})`);
      }
    }
    if (failures.length > 0) {
      throw new Error(`Restored ${steps.length - failures.length} of ${steps.length} paths; failed: ${failures.join(", ")}`);
    }
    return requested;
  }

  static fingerprint(value: string): string { return createHash("sha256").update(value).digest("hex"); }
}
