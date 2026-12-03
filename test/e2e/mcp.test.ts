import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { before, describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { MemStore } from "../../src/store.js";
import {
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
  MCP_TOOLS,
  runMcpServer,
} from "../../src/mcp.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const CLI_PATH = path.join(REPO_ROOT, "dist", "cli.js");
const EXPECTED_TOOLS = [
  "mem_context",
  "mem_search",
  "mem_log",
  "mem_note_add",
  "mem_note_list",
  "mem_dream",
  "mem_rollback",
  "mem_status",
] as const;

interface JsonRpcFrame {
  jsonrpc: "2.0";
  id?: string | number | null;
  result?: any;
  error?: { code: number; message: string; data?: unknown };
}

function makeTempDir(t: TestContext): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "mem-mcp-e2e-")));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

class StdioMcpClient {
  readonly proc: ChildProcessWithoutNullStreams;
  readonly frames: JsonRpcFrame[] = [];
  stderr = "";
  private buffer = "";
  private nextId = 1;
  private readonly waiters = new Map<string | number, (frame: JsonRpcFrame) => void>();
  private readonly exitPromise: Promise<number | null>;

  constructor(root: string) {
    this.proc = spawn(process.execPath, [CLI_PATH, "--root", root, "mcp"], {
      cwd: root,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stderr.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      let idx = this.buffer.indexOf("\n");
      while (idx !== -1) {
        const line = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 1);
        idx = this.buffer.indexOf("\n");
        assert.ok(line.trim().length > 0, "stdout must not contain blank non-protocol lines");
        let frame: JsonRpcFrame;
        try {
          frame = JSON.parse(line) as JsonRpcFrame;
        } catch (err) {
          throw new Error(`stdout line is not valid JSON-RPC: ${JSON.stringify(line)}`, { cause: err });
        }
        assert.equal(frame.jsonrpc, "2.0", `invalid jsonrpc version in ${line}`);
        assert.ok("result" in frame || "error" in frame, `frame is not a JSON-RPC response: ${line}`);
        this.frames.push(frame);
        if (frame.id !== null && frame.id !== undefined) {
          const waiter = this.waiters.get(frame.id);
          if (waiter !== undefined) {
            this.waiters.delete(frame.id);
            waiter(frame);
          }
        }
      }
    });
    this.proc.stderr.on("data", (chunk: string) => {
      this.stderr += chunk;
    });
    this.exitPromise = new Promise((resolve, reject) => {
      this.proc.once("error", reject);
      this.proc.once("exit", (code) => resolve(code));
    });
  }

  sendRaw(text: string): void {
    this.proc.stdin.write(text, "utf8");
  }

  notify(method: string, params?: unknown): void {
    const payload: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) {
      payload.params = params;
    }
    this.sendRaw(`${JSON.stringify(payload)}\n`);
  }

  async request(method: string, params?: unknown, id: string | number = this.nextId++): Promise<JsonRpcFrame> {
    const payload: Record<string, unknown> = { jsonrpc: "2.0", id, method };
    if (params !== undefined) {
      payload.params = params;
    }
    const response = new Promise<JsonRpcFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        reject(new Error(`timed out waiting for ${method} (id=${String(id)}); stderr=${this.stderr}`));
      }, 15_000);
      this.waiters.set(id, (frame) => {
        clearTimeout(timer);
        resolve(frame);
      });
    });
    this.sendRaw(`${JSON.stringify(payload)}\n`);
    return response;
  }

  async callTool(name: string, args?: Record<string, unknown>): Promise<{ text: string; data: any; isError: boolean }> {
    const frame = await this.request("tools/call", { name, arguments: args ?? {} });
    assert.equal(frame.error, undefined, `tools/call ${name} returned JSON-RPC error: ${JSON.stringify(frame.error)}`);
    const result = frame.result as { content: Array<{ type: string; text: string }>; isError?: boolean };
    assert.ok(Array.isArray(result.content) && result.content.length > 0);
    assert.equal(result.content[0].type, "text");
    const text = result.content[0].text;
    return { text, data: JSON.parse(text), isError: result.isError === true };
  }

  async close(expectedExit = 0): Promise<void> {
    this.proc.stdin.end();
    const code = await this.closeWithTimeout();
    assert.equal(code, expectedExit, `unexpected exit code; stderr=${this.stderr}`);
    assert.equal(this.buffer, "", "stdout ended with an unterminated partial frame");
  }

  private async closeWithTimeout(): Promise<number | null> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.exitPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("MCP server did not exit after stdin EOF")), 10_000);
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (this.proc.exitCode === null && this.proc.signalCode === null) {
        this.proc.kill("SIGKILL");
      }
    }
  }
}

before(() => {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const build = spawnSync(npm, ["run", "build"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 120_000,
  });
  assert.equal(build.status, 0, `npm run build failed:\n${build.stderr}\n${build.stdout}`);
  assert.ok(fs.existsSync(CLI_PATH));
});

describe("mem mcp stdio JSON-RPC server", () => {
  it("completes initialize -> initialized -> tools/list -> all 8 tools over line-delimited stdio", async (t) => {
    const root = makeTempDir(t);
    const client = new StdioMcpClient(root);
    t.after(() => {
      if (client.proc.exitCode === null && client.proc.signalCode === null) {
        client.proc.kill("SIGKILL");
      }
    });

    const init = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "e2e-test", version: "1.0.0" },
    });
    assert.deepEqual(init.result, {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "agent-mem", version: "0.2.0" },
    });

    client.notify("notifications/initialized");
    const ping = await client.request("ping");
    assert.deepEqual(ping.result, {});

    const list = await client.request("tools/list");
    const tools = list.result.tools as Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
    assert.deepEqual(tools.map((tool) => tool.name), [...EXPECTED_TOOLS]);
    for (const tool of tools) {
      assert.ok(tool.description.length > 10, `${tool.name} needs a description`);
      assert.equal(tool.inputSchema.type, "object");
    }

    const initialStatus = await client.callTool("mem_status");
    assert.equal(initialStatus.isError, false);
    assert.equal(initialStatus.data.counts.notes, 0);
    assert.equal(initialStatus.data.counts.transcripts, 0);
    assert.equal(initialStatus.data.memory.within_budget, true);

    const logged = await client.callTool("mem_log", {
      session_id: "sess-mcp",
      role: "assistant",
      kind: "message",
      content: "The PokeCenter is on the east side.",
    });
    assert.equal(logged.isError, false);
    assert.equal(logged.data.id, "evt_000001");
    assert.equal(logged.data.seq, 1);
    assert.match(logged.data.hash, /^[0-9a-f]{64}$/);

    const feedback = await client.callTool("mem_log", {
      session_id: "sess-mcp",
      role: "user",
      kind: "feedback",
      content: "Correction: east side -> west side",
      metadata: {
        correction: { contains: "east side", replace_with: "west side", reason: "One-way ledge" },
      },
    });
    assert.equal(feedback.data.id, "evt_000002");
    assert.equal(feedback.data.prev_hash, logged.data.hash);

    const added = await client.callTool("mem_note_add", {
      session_id: "sess-mcp",
      body: "The PokeCenter is on the east side.",
      tags: ["pokemon", "mt-moon"],
      source_events: ["sess-mcp:evt_000001"],
    });
    assert.equal(added.isError, false);
    assert.match(added.data.id, /^note-\d{8}-[0-9a-f]{6}$/);
    assert.equal(added.data.status, "unverified");

    const unverified = await client.callTool("mem_note_list", { status: "unverified" });
    assert.equal(unverified.data.length, 1);
    const verifiedOnly = await client.callTool("mem_note_list", { status: "verified" });
    assert.deepEqual(verifiedOnly.data, []);

    const dream = await client.callTool("mem_dream", { provider: "scripted" });
    assert.equal(dream.isError, false, dream.text);
    assert.equal(dream.data.status, "completed");
    assert.deepEqual(
      dream.data.stages.map((stage: { name: string }) => stage.name),
      ["audit", "consolidate", "curate"],
    );
    assert.equal(dream.data.counts.notes_corrected, 1);
    assert.equal(dream.data.counts.wiki_pages, 1);

    const context = await client.callTool("mem_context");
    assert.equal(context.isError, false);
    assert.match(context.data.memory_md, /west side/);
    assert.ok(!context.data.memory_md.includes("east side"));
    assert.equal(context.data.budget.within_budget, true);
    assert.deepEqual(context.data.warnings, []);

    const search = await client.callTool("mem_search", { query: "PokeCenter west" });
    assert.equal(search.isError, false);
    assert.ok(search.data.length > 0);
    assert.ok(search.data.some((hit: { doc_id: string }) => hit.doc_id.startsWith("wiki:")));

    const searchTx = await client.callTool("mem_search", {
      query: "PokeCenter",
      include_transcripts: true,
      expand_wiki: false,
      limit: 5,
    });
    assert.ok(searchTx.data.some((hit: { layer: string }) => hit.layer === "transcript"));

    const rollback = await client.callTool("mem_rollback", { run_id: dream.data.run_id });
    assert.equal(rollback.isError, false, rollback.text);
    assert.equal(rollback.data.status, "rolled_back");
    assert.equal(fs.readFileSync(path.join(root, ".mem", "MEMORY.md"), "utf8"), "# Memory Index\n");

    const finalStatus = await client.callTool("mem_status");
    assert.equal(finalStatus.data.counts.runs, 1);
    assert.equal(finalStatus.data.last_dream_run.status, "rolled_back");
    assert.equal(finalStatus.data.memory.within_budget, true);

    await client.close(0);
    assert.equal(client.stderr, "", `stderr must stay clean, got: ${client.stderr}`);
    const responseIds = client.frames.map((frame) => frame.id);
    assert.ok(!responseIds.includes(null), "notifications must never receive responses");
    assert.deepEqual(
      [...responseIds].sort((a, b) => Number(a) - Number(b)),
      Array.from({ length: 15 }, (_, i) => i + 1),
    );
  });

  it("negotiates requested protocol versions and defaults when omitted", async (t) => {
    const root = makeTempDir(t);
    const client = new StdioMcpClient(root);
    t.after(() => {
      if (client.proc.exitCode === null && client.proc.signalCode === null) {
        client.proc.kill("SIGKILL");
      }
    });

    const newer = await client.request("initialize", { protocolVersion: "2025-03-26" });
    assert.equal(newer.result.protocolVersion, "2025-03-26");
    const fallback = await client.request("initialize", {});
    assert.equal(fallback.result.protocolVersion, MCP_PROTOCOL_VERSION);
    const unknown = await client.request("initialize", { protocolVersion: "2099-01-01" });
    assert.equal(unknown.result.protocolVersion, MCP_PROTOCOL_VERSION);
    await client.close(0);
    assert.equal(client.stderr, "");
  });

  it("reports parse/method/param errors and tool failures without crashing or polluting stdout", async (t) => {
    const root = makeTempDir(t);
    const client = new StdioMcpClient(root);
    t.after(() => {
      if (client.proc.exitCode === null && client.proc.signalCode === null) {
        client.proc.kill("SIGKILL");
      }
    });

    await client.request("initialize", { protocolVersion: "2024-11-05" });
    client.notify("notifications/initialized");
    client.notify("notifications/cancelled", { requestId: 1 });

    client.sendRaw("{not valid json\n");
    const batch = await client.request("ping", undefined, "batch-check");
    assert.equal(batch.error, undefined);

    const parseErrFrame = client.frames.find((frame) => frame.id === null && frame.error?.code === -32700);
    assert.ok(parseErrFrame !== undefined, "expected a -32700 parse error frame with id null");

    const unknown = await client.request("unknown/method", {}, 42);
    assert.equal(unknown.error?.code, -32601);

    client.sendRaw(`${JSON.stringify({ id: 43, method: "ping" })}\n`);
    const afterInvalid = await client.request("ping", undefined, 44);
    assert.equal(afterInvalid.error, undefined);
    assert.ok(client.frames.some((frame) => frame.id === 43 && frame.error?.code === -32600));

    const badParams = await client.request("tools/call", { arguments: {} }, 45);
    assert.equal(badParams.error?.code, -32602);

    const badRole = await client.callTool("mem_log", {
      session_id: "s1",
      role: "robot",
      kind: "message",
      content: "hi",
    });
    assert.equal(badRole.isError, true);
    assert.match(badRole.data.error, /Invalid role/);

    const traversal = await client.callTool("mem_log", {
      session_id: "../escape",
      role: "user",
      kind: "message",
      content: "hi",
    });
    assert.equal(traversal.isError, true);
    assert.match(traversal.data.error, /session_id/);

    const unknownTool = await client.callTool("mem_nonexistent", {});
    assert.equal(unknownTool.isError, true);
    assert.match(unknownTool.data.error, /Unknown tool/);

    const missingSnapshot = await client.callTool("mem_rollback", { run_id: "run-20990101-000000-000000" });
    assert.equal(missingSnapshot.isError, true);
    assert.match(missingSnapshot.data.error, /Snapshot/);

    const stillAlive = await client.callTool("mem_log", {
      session_id: "s1",
      role: "user",
      kind: "message",
      content: "still working",
    });
    assert.equal(stillAlive.isError, false);
    assert.equal(stillAlive.data.id, "evt_000001");

    await client.close(0);
    assert.equal(client.stderr, "");
    const errorSuiteIds = client.frames.map((frame) => frame.id);
    assert.deepEqual(
      errorSuiteIds.filter((id): id is number => typeof id === "number").sort((a, b) => a - b),
      [1, 2, 3, 4, 5, 6, 42, 43, 44, 45],
    );
    assert.deepEqual(
      errorSuiteIds.filter((id) => typeof id !== "number"),
      [null, "batch-check"],
    );
  });

  it("handles pipelined frames and multi-byte UTF-8 split across stdin chunks", async (t) => {
    const root = makeTempDir(t);
    const client = new StdioMcpClient(root);
    t.after(() => {
      if (client.proc.exitCode === null && client.proc.signalCode === null) {
        client.proc.kill("SIGKILL");
      }
    });

    const payload = Buffer.from(
      [
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }),
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "mem_note_add",
            arguments: { session_id: "中文会话", body: "宝可梦中心在西侧", tags: ["路线"], verified: true },
          },
        }),
        JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "mem_note_list", arguments: {} } }),
        "",
      ].join("\n"),
      "utf8",
    );
    const marker = payload.indexOf(Buffer.from("宝", "utf8")) + 1;
    client.proc.stdin.write(payload.subarray(0, marker));
    await new Promise((resolve) => setTimeout(resolve, 10));
    client.proc.stdin.write(payload.subarray(marker));

    await client.close(0);
    const noteFrame = client.frames.find((frame) => frame.id === 2);
    const listFrame = client.frames.find((frame) => frame.id === 3);
    assert.ok(noteFrame?.result);
    assert.ok(listFrame?.result);
    const note = JSON.parse(noteFrame.result.content[0].text);
    const notes = JSON.parse(listFrame.result.content[0].text);
    assert.equal(note.body, "宝可梦中心在西侧");
    assert.equal(note.session_id, "中文会话");
    assert.equal(note.status, "verified");
    assert.equal(notes.length, 1);
    assert.equal(client.stderr, "");
  });

  it("supports in-process runMcpServer with custom provider default and clean listener teardown", async (t) => {
    const root = makeTempDir(t);
    const store = new MemStore(root);
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = "";
    let err = "";
    stdout.setEncoding("utf8");
    stderr.setEncoding("utf8");
    stdout.on("data", (chunk: string) => {
      out += chunk;
    });
    stderr.on("data", (chunk: string) => {
      err += chunk;
    });

    const serverDone = runMcpServer(store, { provider: "scripted", stdin, stdout, stderr });
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
    stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "mem_dream", arguments: {} } })}\n`,
    );
    stdin.end();
    const exitCode = await serverDone;
    assert.equal(exitCode, 0);
    const lines = out.trim().split("\n").map((line) => JSON.parse(line) as JsonRpcFrame);
    assert.equal(lines.length, 2);
    assert.equal(lines[0].result.serverInfo.name, MCP_SERVER_NAME);
    assert.equal(lines[0].result.serverInfo.version, MCP_SERVER_VERSION);
    const dream = JSON.parse(lines[1].result.content[0].text);
    assert.equal(dream.status, "completed");
    assert.equal(err, "");
    assert.equal(stdin.listenerCount("data"), 0);
    assert.equal(stdin.listenerCount("end"), 0);
    assert.equal(MCP_TOOLS.length, 8);
  });
});
