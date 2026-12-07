import { access, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runFile } from "../src/process.js";
import { assertCheckpointLimits, RecoveryManager } from "../src/recovery.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

async function gitFixture(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "kimi-recovery-"));
  roots.push(root);
  await runFile("git", ["init", "-q", root]);
  await runFile("git", ["-C", root, "config", "user.email", "test@example.invalid"]);
  await runFile("git", ["-C", root, "config", "user.name", "Kimi Subagents Test"]);
  await writeFile(path.join(root, "fixture.txt"), "before\n");
  await runFile("git", ["-C", root, "add", "fixture.txt"]);
  await runFile("git", ["-C", root, "commit", "-q", "-m", "fixture"]);
  return root;
}

async function plainFixture(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "kimi-recovery-plain-"));
  roots.push(root);
  await writeFile(path.join(root, "fixture.txt"), "before\n");
  return root;
}

async function commitFile(root: string, relative: string, content: string | Buffer): Promise<void> {
  await writeFile(path.join(root, relative), content);
  await runFile("git", ["-C", root, "add", relative]);
  await runFile("git", ["-C", root, "commit", "-q", "-m", relative]);
}

async function checkpoint(workspace: string): Promise<{ recovery: RecoveryManager; jobId: string; confirm: string }> {
  const storage = await mkdtemp(path.join(os.tmpdir(), "kimi-recovery-store-"));
  roots.push(storage);
  const recovery = new RecoveryManager(storage);
  const jobId = "22222222-2222-4222-8222-222222222222";
  await recovery.create(jobId, workspace);
  return { recovery, jobId, confirm: `RESTORE ${jobId}` };
}

async function exists(target: string): Promise<boolean> {
  try { await access(target); return true; } catch { return false; }
}

describe("recovery checkpoints", () => {
  it("allows exactly 100,000 files and refuses the next file", () => {
    expect(() => assertCheckpointLimits(100_000, 0)).not.toThrow();
    expect(() => assertCheckpointLimits(100_001, 0)).toThrow("100,000 files");
  });

  it("restores selected tracked paths only after exact confirmation", async () => {
    const workspace = await gitFixture();
    const storage = await mkdtemp(path.join(os.tmpdir(), "kimi-recovery-store-"));
    roots.push(storage);
    const recovery = new RecoveryManager(storage);
    const jobId = "11111111-1111-4111-8111-111111111111";
    await recovery.create(jobId, workspace);
    await recovery.backupBeforeWrite(jobId, [path.join(workspace, "fixture.txt"), "relative-only.txt"]);
    await writeFile(path.join(workspace, "fixture.txt"), "after\n");
    await expect(recovery.restore(jobId, ["fixture.txt"], "wrong")).rejects.toThrow("Explicit confirmation required");
    await recovery.restore(jobId, ["fixture.txt"], `RESTORE ${jobId}`);
    expect(await readFile(path.join(workspace, "fixture.txt"), "utf8")).toBe("before\n");
  });

  it("removes files the job created and restores the rest of the request", async () => {
    for (const workspace of [await gitFixture(), await plainFixture()]) {
      const { recovery, jobId, confirm } = await checkpoint(workspace);
      await recovery.backupBeforeWrite(jobId, ["sub/new.txt", "fixture.txt"]);
      await mkdir(path.join(workspace, "sub"));
      await writeFile(path.join(workspace, "sub", "new.txt"), "created\n");
      await writeFile(path.join(workspace, "fixture.txt"), "after\n");
      expect(await recovery.restore(jobId, ["sub/new.txt", "fixture.txt"], confirm)).toEqual(["sub/new.txt", "fixture.txt"]);
      expect(await exists(path.join(workspace, "sub", "new.txt"))).toBe(false);
      expect(await readFile(path.join(workspace, "fixture.txt"), "utf8")).toBe("before\n");
    }
  });

  it("changes nothing when one requested path cannot be restored", async () => {
    for (const workspace of [await gitFixture(), await plainFixture()]) {
      const { recovery, jobId, confirm } = await checkpoint(workspace);
      await recovery.backupBeforeWrite(jobId, ["new.txt", "fixture.txt"]);
      await writeFile(path.join(workspace, "new.txt"), "created\n");
      await writeFile(path.join(workspace, "fixture.txt"), "after\n");
      await expect(recovery.restore(jobId, ["fixture.txt", "new.txt", "unknown.txt"], confirm)).rejects.toThrow("Path was not checkpointed: unknown.txt");
      expect(await readFile(path.join(workspace, "fixture.txt"), "utf8")).toBe("after\n");
      expect(await exists(path.join(workspace, "new.txt"))).toBe(true);
    }
  });

  // `mv` needs no delete permission, so a job can move a tracked file away and
  // then write the same path. It is missing at that moment but not new.
  it("restores a tracked file the job moved away and then rewrote", async () => {
    const workspace = await gitFixture();
    const { recovery, jobId, confirm } = await checkpoint(workspace);
    await rename(path.join(workspace, "fixture.txt"), path.join(workspace, "old.txt"));
    await recovery.backupBeforeWrite(jobId, ["fixture.txt"]);
    await writeFile(path.join(workspace, "fixture.txt"), "rewritten\n");
    await recovery.restore(jobId, ["fixture.txt"], confirm);
    expect((await readFile(path.join(workspace, "fixture.txt"), "utf8")).trim()).toBe("before");
  });

  it("removes a recreated file the user had already deleted or renamed", async () => {
    const workspace = await gitFixture();
    await commitFile(workspace, "renamed-from.txt", "a file long enough to be detected as a rename\n");
    await rm(path.join(workspace, "fixture.txt"));
    await runFile("git", ["-C", workspace, "mv", "renamed-from.txt", "renamed-to.txt"]);
    const { recovery, jobId, confirm } = await checkpoint(workspace);
    await recovery.backupBeforeWrite(jobId, ["fixture.txt", "renamed-from.txt"]);
    await writeFile(path.join(workspace, "fixture.txt"), "back again\n");
    await writeFile(path.join(workspace, "renamed-from.txt"), "back again\n");
    await recovery.restore(jobId, ["fixture.txt", "renamed-from.txt"], confirm);
    expect(await exists(path.join(workspace, "fixture.txt"))).toBe(false);
    expect(await exists(path.join(workspace, "renamed-from.txt"))).toBe(false);
  });

  it("restores binary files from the baseline commit byte for byte", async () => {
    const workspace = await gitFixture();
    const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x80, 0x0a]);
    await commitFile(workspace, "image.png", image);
    const { recovery, jobId, confirm } = await checkpoint(workspace);
    await writeFile(path.join(workspace, "image.png"), "overwritten by a script");
    await recovery.restore(jobId, ["image.png"], confirm);
    expect(await readFile(path.join(workspace, "image.png"))).toEqual(image);
  });

  it("checkpoints and restores a workspace that is a repository subdirectory", async () => {
    const root = await gitFixture();
    const workspace = path.join(root, "pkg");
    await mkdir(workspace);
    await commitFile(root, "pkg/fixture.txt", "package\n");
    await writeFile(path.join(workspace, "notes.txt"), "untracked\n");
    const { recovery, jobId, confirm } = await checkpoint(workspace);
    await writeFile(path.join(workspace, "fixture.txt"), "after\n");
    await writeFile(path.join(workspace, "notes.txt"), "after\n");
    await recovery.restore(jobId, ["fixture.txt", "notes.txt"], confirm);
    expect((await readFile(path.join(workspace, "fixture.txt"), "utf8")).trim()).toBe("package");
    expect(await readFile(path.join(workspace, "notes.txt"), "utf8")).toBe("untracked\n");
  });

  it("records every path when Kimi asks for several writes at once", async () => {
    const workspace = await plainFixture();
    const { recovery, jobId } = await checkpoint(workspace);
    const names = Array.from({ length: 12 }, (_, index) => `new-${index}.txt`);
    await Promise.all(names.map((name) => recovery.backupBeforeWrite(jobId, [name])));
    expect((await recovery.load(jobId)).absent.sort()).toEqual([...names].sort());
  });

  it("never removes through a link that leaves the workspace", async () => {
    const workspace = await plainFixture();
    const outside = await plainFixture();
    const { recovery, jobId, confirm } = await checkpoint(workspace);
    await recovery.backupBeforeWrite(jobId, ["sub/fixture.txt"]);
    await symlink(outside, path.join(workspace, "sub"), process.platform === "win32" ? "junction" : "dir");
    await expect(recovery.restore(jobId, ["sub/fixture.txt"], confirm)).rejects.toThrow("outside the workspace");
    expect(await exists(path.join(outside, "fixture.txt"))).toBe(true);
  });

  it("refuses a created path that has since become a directory", async () => {
    const workspace = await plainFixture();
    const { recovery, jobId, confirm } = await checkpoint(workspace);
    await recovery.backupBeforeWrite(jobId, ["new"]);
    await mkdir(path.join(workspace, "new"));
    await writeFile(path.join(workspace, "new", "keep.txt"), "keep\n");
    await expect(recovery.restore(jobId, ["new"], confirm)).rejects.toThrow("now a directory");
    expect(await exists(path.join(workspace, "new", "keep.txt"))).toBe(true);
  });

  // Checked as a limit rather than by writing a real gigabyte: the assertion is
  // the guard, and allocating 1 GiB makes the suite fail on a full disk.
  it("refuses checkpoints above 1 GiB", () => {
    expect(() => assertCheckpointLimits(1, 1024 ** 3)).not.toThrow();
    expect(() => assertCheckpointLimits(1, 1024 ** 3 + 1)).toThrow("1 GiB");
  });
});
