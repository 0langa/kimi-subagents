import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { JobManager } from "../../src/job-manager.js";
import { runFile } from "../../src/process.js";
import { RecordStore } from "../../src/storage.js";

// Drives the installed Kimi Code binary with a scripted model on localhost, so it
// needs no Kimi plan and never touches the real login. Kimi's own tools, approval
// payloads and login lookup are real; only the model's answers are canned.

interface ToolCall { name: string; args: Record<string, unknown> }

// One entry per model turn. Several calls in one turn run as parallel tool calls.
const SCRIPT: ToolCall[][] = [
  [
    { name: "Write", args: { path: "created.txt", content: "created by kimi\n" } },
    { name: "Write", args: { path: "sub/a-long-directory-name/another-long-directory-name/created.txt", content: "created by kimi\n" } }
  ],
  [{ name: "Bash", args: { command: "mv moved.txt elsewhere.txt" } }],
  [{ name: "Write", args: { path: "moved.txt", content: "rewritten by kimi\n" } }],
  [{ name: "Read", args: { path: "edited.txt" } }],
  [{ name: "Edit", args: { path: "edited.txt", old_string: "original edited", new_string: "changed by kimi" } }],
  [{ name: "Bash", args: { command: "rm elsewhere.txt" } }],
  // Kimi's approval text is cut at 50 characters, so only the shell guard sees this rm.
  [{ name: "Bash", args: { command: "echo padding-padding-padding-padding-padding-padding && rm elsewhere.txt" } }]
];

const roots: string[] = [];
const toolResults: string[] = [];
const priorHome = process.env.KIMI_CODE_HOME;
let server: Server;
let manager: JobManager;
let workspace: string;

const exists = (target: string): Promise<boolean> => access(target).then(() => true, () => false);

function completion(messages: Array<{ role: string; content: unknown }>, hasTools: boolean): string {
  const turn = hasTools ? messages.filter((message) => message.role === "assistant").length : SCRIPT.length;
  const calls = SCRIPT[turn];
  const delta = calls
    ? { role: "assistant", tool_calls: calls.map((call, index) => ({ index, id: `call_${turn}_${index}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } })) }
    : { role: "assistant", content: "scripted run finished" };
  const base = { id: `scripted-${turn}`, object: "chat.completion.chunk", created: 0, model: "scripted" };
  return [
    { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }
  ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
}

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
    request.on("end", () => {
      if (!request.url?.endsWith("/chat/completions")) {
        response.writeHead(404, { "content-type": "application/json" }).end("{}");
        return;
      }
      const payload = JSON.parse(body) as { messages: Array<{ role: string; content: unknown }>; tools?: unknown[] };
      toolResults.splice(0, Infinity, ...payload.messages.filter((message) => message.role === "tool").map((message) => JSON.stringify(message.content)));
      response.writeHead(200, { "content-type": "text/event-stream" }).end(completion(payload.messages, Boolean(payload.tools?.length)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const baseUrl = `${origin}/coding/v1`;

  // Same shape as a kimi.ai login: a non-default oauth_host is part of the key.
  const key = `kimi-code-env-${createHash("sha256").update(JSON.stringify({ oauthHost: origin, baseUrl })).digest("hex").slice(0, 16)}`;
  const home = await mkdtemp(path.join(os.tmpdir(), "kimi-scripted-home-"));
  const storage = await mkdtemp(path.join(os.tmpdir(), "kimi-scripted-store-"));
  workspace = await mkdtemp(path.join(os.tmpdir(), "kimi-scripted-"));
  roots.push(home, storage, workspace);
  await mkdir(path.join(home, "credentials"));
  await writeFile(path.join(home, "credentials", `${key}.json`), JSON.stringify({
    access_token: "scripted", refresh_token: "scripted", expires_at: Math.floor(Date.now() / 1000) + 86_400, scope: "kimi-code", token_type: "Bearer", expires_in: 86_400
  }));
  await writeFile(path.join(home, "config.toml"), [
    'default_model = "kimi-code/scripted"',
    '[providers."managed:kimi-code"]',
    'type = "kimi"',
    'api_key = ""',
    `base_url = "${baseUrl}"`,
    '[providers."managed:kimi-code".oauth]',
    'storage = "file"',
    `key = "oauth/${key}"`,
    `oauth_host = "${origin}"`,
    '[models."kimi-code/scripted"]',
    'provider = "managed:kimi-code"',
    'model = "scripted"',
    "max_context_size = 262144",
    'capabilities = [ "tool_use" ]'
  ].join("\n"));

  await runFile("git", ["init", "-q", workspace]);
  await writeFile(path.join(workspace, "moved.txt"), "original moved\n");
  await writeFile(path.join(workspace, "edited.txt"), "original edited\n");
  await runFile("git", ["-C", workspace, "add", "-A"]);
  await runFile("git", ["-C", workspace, "-c", "user.email=live@test", "-c", "user.name=live", "commit", "-qm", "seed"]);

  process.env.KIMI_CODE_HOME = home;
  manager = new JobManager(new RecordStore(storage));
  await manager.initialize();
});

afterAll(async () => {
  if (priorHome === undefined) delete process.env.KIMI_CODE_HOME; else process.env.KIMI_CODE_HOME = priorHome;
  await manager?.shutdown();
  server?.closeAllConnections();
  server?.close();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })));
});

describe("real Kimi binary with a scripted model", () => {
  it("finds a login stored under a non-default oauth_host", async () => {
    const preflight = await manager.preflight(workspace);
    expect(preflight.errors).toEqual([]);
    expect(preflight.kimi.authenticated).toBe(true);
  });

  it("runs an execute job and rolls back what it changed", async () => {
    const started = await manager.start({ task: "scripted", jobType: "execute", workspace, timeoutSeconds: 120 });
    const finished = await manager.wait(started.id, 150, true);
    const detail = JSON.stringify({ error: finished.error, diagnostics: finished.diagnostics, blocked: finished.blockedActions, toolResults }, null, 2);
    expect(finished.status, detail).toBe("completed");
    expect(finished.finalMessage, detail).toContain("scripted run finished");

    const deep = "sub/a-long-directory-name/another-long-directory-name/created.txt";
    expect(await exists(path.join(workspace, "created.txt")), detail).toBe(true);
    expect(await exists(path.join(workspace, deep)), detail).toBe(true);
    expect(await readFile(path.join(workspace, "moved.txt"), "utf8"), detail).toContain("rewritten by kimi");
    expect(await readFile(path.join(workspace, "edited.txt"), "utf8"), detail).toContain("changed by kimi");
    // Deletion was not delegated: the broker refuses the plain rm, the guard the hidden one.
    expect(await exists(path.join(workspace, "elsewhere.txt")), detail).toBe(true);
    expect(finished.blockedActions.map((action) => action.source).sort(), detail).toEqual(["acp-broker", "shell-guard"]);

    await manager.restore(started.id, ["created.txt", deep, "moved.txt", "edited.txt"], `RESTORE ${started.id}`);
    expect(await exists(path.join(workspace, "created.txt"))).toBe(false);
    expect(await exists(path.join(workspace, deep))).toBe(false);
    expect((await readFile(path.join(workspace, "moved.txt"), "utf8")).trim()).toBe("original moved");
    expect((await readFile(path.join(workspace, "edited.txt"), "utf8")).trim()).toBe("original edited");
  }, 200_000);
});
