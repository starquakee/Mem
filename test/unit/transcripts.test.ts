import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { describe, it, type TestContext } from "node:test";

import {
  EVENT_KINDS,
  GENESIS_HASH,
  ROLES,
  computeEventHash,
  estimateTokens,
  verifyEventHash,
  type TranscriptEvent,
} from "../../src/models.js";
import { MemStore, withFileLockAsync } from "../../src/store.js";
import {
  EVENT_ID_RE,
  EventNotFoundError,
  SESSION_SUFFIX,
  TRANSCRIPT_LOCKS_DIR,
  TranscriptError,
  TranscriptStore,
} from "../../src/transcripts.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const COMPILED_TRANSCRIPTS_URL = new URL("../../src/transcripts.js", import.meta.url).href;
const COMPILED_STORE_URL = new URL("../../src/store.js", import.meta.url).href;
const IS_POSIX = process.platform !== "win32";

type TreeEntry = ["dir", ""] | ["file", Buffer] | ["symlink", string];

function makeTempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "mem-transcripts-test-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeStore(root: string): TranscriptStore {
  return new TranscriptStore(new MemStore(root));
}

function snapshotTree(root: string): Record<string, TreeEntry> {
  const entries: Record<string, TreeEntry> = {};
  const walk = (current: string): void => {
    for (const name of readdirSync(current).sort()) {
      const full = path.join(current, name);
      const rel = path.relative(root, full).split(path.sep).join("/");
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) {
        entries[rel] = ["symlink", readlinkSync(full)];
      } else if (stat.isDirectory()) {
        entries[rel] = ["dir", ""];
        walk(full);
      } else {
        entries[rel] = ["file", readFileSync(full)];
      }
    }
  };
  walk(root);
  return entries;
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = sortKeysDeep(record[key]);
    }
    return sorted;
  }
  return value;
}

function canonicalHash(record: Record<string, unknown>): string {
  const payload = Object.fromEntries(Object.entries(record).filter(([key]) => key !== "hash"));
  return createHash("sha256")
    .update(JSON.stringify(sortKeysDeep(payload)), "utf8")
    .digest("hex");
}

function eventToDict(event: TranscriptEvent): Record<string, unknown> {
  return {
    id: event.id,
    session_id: event.session_id,
    seq: event.seq,
    timestamp: event.timestamp,
    role: event.role,
    kind: event.kind,
    content: event.content,
    metadata: { ...event.metadata },
    prev_hash: event.prev_hash,
    hash: event.hash,
  };
}

function readRawRecords(store: MemStore, sessionId: string): Array<Record<string, unknown>> {
  const raw = readFileSync(path.join(store.transcriptsDir, `${sessionId}.jsonl`), "utf8");
  assert.ok(raw.endsWith("\n"));
  return raw
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function rewriteRawRecords(
  store: MemStore,
  sessionId: string,
  records: Array<Record<string, unknown>>,
): void {
  const text = records
    .map((record) => `${JSON.stringify(sortKeysDeep(record))}\n`)
    .join("");
  writeFileSync(path.join(store.transcriptsDir, `${sessionId}.jsonl`), text, "utf8");
}

function resolvePython(): string {
  const candidates = [
    process.env.PYTHON,
    "python3",
    path.join(REPO_ROOT, ".venv", "bin", "python3"),
    path.join(REPO_ROOT, "python", ".venv", "bin", "python3"),
    "/opt/homebrew/bin/python3",
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    if (candidate.includes(path.sep) && !existsSync(candidate)) {
      continue;
    }
    const probe = spawnSync(
      candidate,
      ["-c", "import sys; assert sys.version_info >= (3, 11); import mem.transcripts"],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, PYTHONPATH: path.join(REPO_ROOT, "python", "src") },
        encoding: "utf8",
      },
    );
    if (probe.status === 0) {
      return candidate;
    }
  }
  throw new Error("No Python >= 3.11 interpreter could import mem.transcripts");
}

function runPython(python: string, script: string, args: string[] = []): string {
  const proc = spawnSync(python, ["-c", script, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, PYTHONPATH: path.join(REPO_ROOT, "python", "src") },
    encoding: "utf8",
  });
  assert.equal(proc.status, 0, proc.stderr);
  return proc.stdout;
}

interface ChildResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function spawnChild(
  t: TestContext,
  source: string,
  args: string[],
): { child: ChildProcess; done: Promise<ChildResult> } {
  const child = spawn(process.execPath, ["--input-type=module", "-e", source, ...args], {
    cwd: REPO_ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const done = new Promise<ChildResult>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
  return { child, done };
}

describe("TranscriptStore append and event schema", () => {
  it("writes sequential per-session IDs, 1-based seq, and Python-compatible files", (t) => {
    const root = makeTempDir(t);
    const store = new MemStore(root);
    const transcripts = new TranscriptStore(store);

    const first = transcripts.append("sess-alpha", "user", "message", "Hello");
    const second = transcripts.append(
      "sess-alpha",
      "assistant",
      "tool_call",
      "lookup()",
      { tool: "search" },
    );
    const third = transcripts.append("sess-beta", "system", "feedback", "好");
    const fourth = transcripts.append("sess-alpha", "tool", "tool_result", "result");

    assert.ok(existsSync(path.join(store.transcriptsDir, "sess-alpha.jsonl")));
    assert.ok(existsSync(path.join(store.transcriptsDir, "sess-beta.jsonl")));

    assert.equal(first.id, "evt_000001");
    assert.equal(first.seq, 1);
    assert.equal(first.prev_hash, GENESIS_HASH);
    assert.equal(second.id, "evt_000002");
    assert.equal(second.seq, 2);
    assert.equal(second.prev_hash, first.hash);
    assert.equal(fourth.id, "evt_000003");
    assert.equal(fourth.seq, 3);
    assert.equal(third.id, "evt_000001");
    assert.equal(third.seq, 1);
    assert.equal(third.session_id, "sess-beta");
    assert.deepEqual(second.metadata, { tool: "search" });
    assert.match(first.timestamp, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);

    assert.deepEqual(transcripts.listSessions(), ["sess-alpha", "sess-beta"]);
    assert.equal(SESSION_SUFFIX, ".jsonl");
  });

  it("links genesis and subsequent hashes using canonical UTF-8 SHA-256", (t) => {
    const root = makeTempDir(t);
    const store = new MemStore(root);
    const transcripts = new TranscriptStore(store);

    const appended = [
      transcripts.append("mt-moon", "user", "message", "PokeCenter 在西边 🚀", { step: 1 }),
      transcripts.append("mt-moon", "assistant", "message", "Checking map", { step: 2 }),
      transcripts.append("mt-moon", "tool", "tool_result", "ledge=one-way", { step: 3 }),
    ];

    const rawText = readFileSync(path.join(store.transcriptsDir, "mt-moon.jsonl"), "utf8");
    assert.ok(rawText.includes("PokeCenter 在西边 🚀"));
    assert.ok(!rawText.includes("\\u"));

    const records = readRawRecords(store, "mt-moon");
    assert.equal(records.length, 3);
    appended.forEach((event, index) => {
      const record = records[index];
      const seq = index + 1;
      assert.deepEqual(Object.keys(record).sort(), [
        "content",
        "hash",
        "id",
        "kind",
        "metadata",
        "prev_hash",
        "role",
        "seq",
        "session_id",
        "timestamp",
      ]);
      assert.equal(record.seq, seq);
      assert.equal(record.id, `evt_${String(seq).padStart(6, "0")}`);
      assert.equal(record.prev_hash, seq === 1 ? GENESIS_HASH : records[index - 1].hash);
      assert.equal(record.hash, canonicalHash(record));
      assert.equal(typeof record.hash, "string");
      assert.equal((record.hash as string).length, 64);
      assert.equal(verifyEventHash(event), true);
      assert.deepEqual(eventToDict(event), record);
      assert.equal(
        rawText.split("\n")[index],
        JSON.stringify(sortKeysDeep(record)),
        "on-disk line must be canonical sorted JSON",
      );
    });

    assert.equal(transcripts.verifyChain("mt-moon"), true);
  });

  it("never rewrites existing bytes when appending multiline content", (t) => {
    const root = makeTempDir(t);
    const store = new MemStore(root);
    const transcripts = new TranscriptStore(store);
    const filePath = path.join(store.transcriptsDir, "append-only.jsonl");

    transcripts.append("append-only", "user", "message", "first line\nwith newline");
    const before = readFileSync(filePath);
    transcripts.append("append-only", "assistant", "message", "second");
    const middle = readFileSync(filePath);
    transcripts.append("append-only", "user", "feedback", "third");
    const after = readFileSync(filePath);

    assert.ok(middle.subarray(0, before.length).equals(before));
    assert.ok(after.subarray(0, middle.length).equals(middle));
    assert.ok(before.length < middle.length && middle.length < after.length);
    assert.equal(transcripts.verifyChain("append-only"), true);
  });

  it("supports empty content and deep-copies metadata", (t) => {
    const transcripts = makeStore(makeTempDir(t));

    const empty = transcripts.append("s1", "system", "message", "");
    assert.equal(empty.content, "");
    assert.deepEqual(empty.metadata, {});

    const metadata: Record<string, unknown> = { nested: { items: [1, 2] }, ok: true };
    const event = transcripts.append("s1", "tool", "tool_call", "run", metadata);
    (metadata.nested as { items: number[] }).items = [99];
    metadata.extra = "later";

    assert.deepEqual(event.metadata, { nested: { items: [1, 2] }, ok: true });
    const stored = transcripts.getEvent("s1:evt_000002");
    assert.deepEqual(stored.metadata, { nested: { items: [1, 2] }, ok: true });
    assert.notEqual(stored.metadata, event.metadata);
    assert.equal(transcripts.verifyChain("s1"), true);
  });

  it("round-trips Unicode line separators and CRLF without breaking the chain", (t) => {
    const transcripts = makeStore(makeTempDir(t));
    const tricky = "a\u2028b\u2029c\x85d\x1ce\x1df\x1eg\r\nh\ni\tj";
    const first = transcripts.append("unicode", "user", "message", tricky);
    const second = transcripts.append("unicode", "assistant", "message", "回复\u2028完毕");

    assert.deepEqual(transcripts.readSession("unicode"), [first, second]);
    assert.equal(transcripts.getEvent("unicode:evt_000001").content, tricky);
    assert.equal(transcripts.verifyChain("unicode"), true);
  });

  it("matches the pinned Python golden fixture byte-for-byte", (t) => {
    const store = new MemStore(makeTempDir(t));
    const transcripts = new TranscriptStore(store);
    const filePath = path.join(store.transcriptsDir, "golden.jsonl");

    const e1: TranscriptEvent = {
      id: "evt_000001",
      session_id: "golden",
      seq: 1,
      role: "user",
      kind: "message",
      content: "PokeCenter 在西边 🚀\u2028走",
      prev_hash: GENESIS_HASH,
      hash: "7e362d26d338db91ac78d85c351b26fcc2793ea1ed65561a90cb2fb8e1a9976d",
      timestamp: "2026-12-03T08:00:00.123456Z",
      metadata: { z: "末", a: 1, nested: { b: true, a: [1, "二"] } },
    };
    const e2: TranscriptEvent = {
      id: "evt_000002",
      session_id: "golden",
      seq: 2,
      role: "assistant",
      kind: "tool_call",
      content: "lookup()",
      prev_hash: e1.hash,
      hash: "b27e1a32b36830594b79f9c388a88dd4c8c8e23ccddd9d50bd5ab90e57b6ad76",
      timestamp: "2026-12-03T08:00:01.000001Z",
      metadata: {},
    };

    writeFileSync(filePath, `${JSON.stringify(sortKeysDeep(eventToDict(e1)))}\n${JSON.stringify(sortKeysDeep(eventToDict(e2)))}\n`, "utf8");

    assert.equal(computeEventHash(e1), e1.hash);
    assert.equal(computeEventHash(e2), e2.hash);
    assert.deepEqual(transcripts.readSession("golden"), [e1, e2]);
    assert.equal(transcripts.verifyChain("golden"), true);
  });
});

describe("TranscriptStore listSessions and readSession", () => {
  it("filters non-JSONL entries, symlinks, directories, lockfiles, and sorts by code point", { skip: !IS_POSIX }, (t) => {
    const store = new MemStore(makeTempDir(t));
    const transcripts = new TranscriptStore(store);
    assert.deepEqual(transcripts.listSessions(), []);

    transcripts.append("beta", "user", "message", "b");
    transcripts.append("alpha", "user", "message", "a");
    transcripts.append("\u{1F600}", "user", "message", "astral");
    transcripts.append("\uE000", "user", "message", "bmp");

    writeFileSync(path.join(store.transcriptsDir, "notes.txt"), "ignore", "utf8");
    writeFileSync(path.join(store.transcriptsDir, ".jsonl"), "{}\n", "utf8");
    writeFileSync(path.join(store.transcriptsDir, "..jsonl"), "{}\n", "utf8");
    mkdirSync(path.join(store.transcriptsDir, "subdir.jsonl"));
    symlinkSync(path.join(store.transcriptsDir, "alpha.jsonl"), path.join(store.transcriptsDir, "link.jsonl"));
    symlinkSync(path.join(store.transcriptsDir, "missing.jsonl"), path.join(store.transcriptsDir, "broken.jsonl"));
    mkdirSync(path.join(store.transcriptsDir, TRANSCRIPT_LOCKS_DIR), { recursive: true });
    writeFileSync(path.join(store.transcriptsDir, TRANSCRIPT_LOCKS_DIR, "alpha.lock"), "{}\n", "utf8");

    assert.deepEqual(transcripts.listSessions(), ["alpha", "beta", "\uE000", "\u{1F600}"]);
  });

  it("handles a missing transcripts directory and missing or empty session logs", (t) => {
    const store = new MemStore(makeTempDir(t));
    const transcripts = new TranscriptStore(store);

    assert.deepEqual(transcripts.readSession("missing"), []);
    assert.deepEqual(transcripts.listSessions(), []);
    assert.equal(transcripts.verifyChain("missing"), true);

    writeFileSync(path.join(store.transcriptsDir, "empty.jsonl"), "", "utf8");
    assert.equal(transcripts.verifyChain("empty"), true);
    assert.deepEqual(transcripts.readSession("empty"), []);

    rmSync(store.transcriptsDir, { recursive: true });
    assert.deepEqual(transcripts.listSessions(), []);
    assert.deepEqual(transcripts.readSession("missing"), []);
  });
});

describe("TranscriptStore getEvent", () => {
  it("resolves references including colons inside session IDs", (t) => {
    const transcripts = makeStore(makeTempDir(t));
    const first = transcripts.append("s1", "user", "message", "one");
    const second = transcripts.append("s1", "assistant", "message", "two");
    const colonEvent = transcripts.append("team:alpha", "user", "message", "colon");

    assert.deepEqual(transcripts.getEvent("s1:evt_000001"), first);
    assert.deepEqual(transcripts.getEvent("s1:evt_000002"), second);
    assert.deepEqual(transcripts.getEvent("team:alpha:evt_000001"), colonEvent);
  });

  it("throws TranscriptError (not EventNotFoundError) for malformed references", (t) => {
    const transcripts = makeStore(makeTempDir(t));
    transcripts.append("s1", "user", "message", "one");

    const badRefs: unknown[] = [
      "",
      "   ",
      123,
      null,
      undefined,
      "no-colon",
      "s1:",
      ":evt_000001",
      "s1:evt_1",
      "s1:evt_000000",
      "s1:evt_abcdef",
      "s1:EVT_000001",
      "s1:evt_000001 ",
      "s1:evt_000001\n",
      "s1:evt_٠٠٠٠٠١",
      "s1:evt_０００００１",
      "../escape:evt_000001",
      "a/b:evt_000001",
      "a\\b:evt_000001",
    ];
    for (const ref of badRefs) {
      assert.throws(
        () => transcripts.getEvent(ref as string),
        (err: unknown) => {
          assert.ok(err instanceof TranscriptError, `expected TranscriptError for ${String(ref)}`);
          assert.ok(!(err instanceof EventNotFoundError), `unexpected EventNotFoundError for ${String(ref)}`);
          return true;
        },
      );
    }
  });

  it("throws EventNotFoundError when the referenced event is absent", (t) => {
    const transcripts = makeStore(makeTempDir(t));
    transcripts.append("s1", "user", "message", "one");

    for (const ref of [
      "missing:evt_000001",
      "s1:evt_000002",
      "s1:evt_999999",
      "s1:evt_0000001",
      `s1:evt_${"9".repeat(400)}`,
    ]) {
      assert.throws(() => transcripts.getEvent(ref), EventNotFoundError);
    }
  });

  it("enforces the six-or-more digit event ID pattern", () => {
    assert.ok(EVENT_ID_RE.test("evt_000001"));
    assert.ok(EVENT_ID_RE.test("evt_1000000"));
    assert.ok(!EVENT_ID_RE.test("evt_00000"));
    assert.ok(!EVENT_ID_RE.test("evt_000001\n"));
    assert.ok(!EVENT_ID_RE.test("EVT_000001"));
    assert.ok(!EVENT_ID_RE.test("evt_٠٠٠٠٠١"));
    assert.ok(!EVENT_ID_RE.test("evt_０００００１"));
  });
});

describe("TranscriptStore input validation", () => {
  it("rejects invalid session IDs on every method without touching disk", (t) => {
    const root = makeTempDir(t);
    const store = new MemStore(root);
    const transcripts = new TranscriptStore(store);
    const before = snapshotTree(root);

    const badIds: unknown[] = [
      "",
      "   ",
      ".",
      "..",
      "../escape",
      "a/b",
      "a\\b",
      "/abs",
      "bad\0id",
      null,
      undefined,
      42,
      {},
      ["s1"],
      "\uD800",
    ];
    for (const badId of badIds) {
      assert.throws(() => transcripts.append(badId as string, "user", "message", "hello"), /session_id/);
      assert.throws(() => transcripts.readSession(badId as string), /session_id/);
      assert.throws(() => transcripts.verifyChain(badId as string), /session_id/);
      assert.throws(() => transcripts.sessionPath(badId as string), /session_id/);
      assert.throws(() => transcripts.sessionLockPath(badId as string), /session_id/);
      if (typeof badId === "string") {
        assert.throws(() => transcripts.getEvent(`${badId}:evt_000001`), /session_id/);
      }
    }

    assert.deepEqual(snapshotTree(root), before);
    assert.deepEqual(transcripts.listSessions(), []);
  });

  it("rejects invalid roles, kinds, and non-string content without creating files", (t) => {
    const store = new MemStore(makeTempDir(t));
    const transcripts = new TranscriptStore(store);

    for (const role of ["admin", "User", "", null, 123, ["user"], { r: "user" }]) {
      assert.throws(() => transcripts.append("s1", role as string, "message", "hello"), /role/);
    }
    for (const kind of ["text", "Message", "", null, 123, ["message"], { k: "message" }]) {
      assert.throws(() => transcripts.append("s1", "user", kind as string, "hello"), /kind/);
    }
    for (const content of [null, undefined, 123, Buffer.from("bytes"), ["text"], {}, "\uD800"]) {
      assert.throws(() => transcripts.append("s1", "user", "message", content as string), /content/);
    }

    assert.deepEqual(readdirSync(store.transcriptsDir), []);
  });

  it("accepts every declared role and event kind", (t) => {
    const transcripts = makeStore(makeTempDir(t));
    for (const role of [...ROLES].sort()) {
      for (const kind of [...EVENT_KINDS].sort()) {
        const sessionId = `${role}-${kind}`;
        const event = transcripts.append(sessionId, role, kind, "ok");
        assert.equal(event.role, role);
        assert.equal(event.kind, kind);
        assert.equal(transcripts.verifyChain(sessionId), true);
      }
    }
  });

  it("rejects non-JSON or unsafe metadata and leaves existing logs untouched", (t) => {
    const store = new MemStore(makeTempDir(t));
    const transcripts = new TranscriptStore(store);
    transcripts.append("s1", "user", "message", "valid");
    const filePath = path.join(store.transcriptsDir, "s1.jsonl");
    const before = readFileSync(filePath);

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const badMetadata: unknown[] = [
      [1, 2],
      "not-a-dict",
      42,
      () => 1,
      { bad: () => 1 },
      { bad: Symbol("s") },
      { bad: 10n },
      { nan: NaN },
      { inf: Infinity },
      { ninf: -Infinity },
      { float: 1.5 },
      { unsafe: Number.MAX_SAFE_INTEGER + 1 },
      { date: new Date() },
      { map: new Map() },
      { nested: { [Symbol("k")]: 1 } },
      { missing: undefined },
      { lone: "\uD800" },
      cyclic,
    ];

    for (const metadata of badMetadata) {
      assert.throws(
        () => transcripts.append("s1", "user", "message", "invalid", metadata as Record<string, unknown>),
        /metadata/,
      );
      assert.deepEqual(readFileSync(filePath), before);
      assert.equal(transcripts.verifyChain("s1"), true);
    }
    assert.deepEqual(readdirSync(store.transcriptsDir).sort(), [TRANSCRIPT_LOCKS_DIR, "s1.jsonl"]);
    assert.deepEqual(readdirSync(path.join(store.transcriptsDir, TRANSCRIPT_LOCKS_DIR)), []);
  });
});

describe("TranscriptStore tamper and corruption detection", () => {
  it("detects content edits and recomputed-hash forgery on earlier lines", (t) => {
    const store = new MemStore(makeTempDir(t));
    const transcripts = new TranscriptStore(store);
    for (const text of ["east entrance", "hit ledge", "fainted"]) {
      transcripts.append("mt-moon", "user", "message", text);
    }
    assert.equal(transcripts.verifyChain("mt-moon"), true);

    const records = readRawRecords(store, "mt-moon");
    records[0].content = "west entrance";
    rewriteRawRecords(store, "mt-moon", records);
    assert.equal(transcripts.verifyChain("mt-moon"), false);

    records[0].hash = canonicalHash(records[0]);
    assert.notEqual(records[0].hash, records[1].prev_hash);
    rewriteRawRecords(store, "mt-moon", records);
    assert.equal(transcripts.verifyChain("mt-moon"), false);
  });

  it("detects edits to role, kind, metadata, or timestamp", (t) => {
    const store = new MemStore(makeTempDir(t));
    const transcripts = new TranscriptStore(store);
    transcripts.append("s1", "user", "message", "one", { tag: "a" });
    transcripts.append("s1", "assistant", "message", "two");

    const replacements: Record<string, unknown> = {
      role: "system",
      kind: "feedback",
      metadata: { tag: "b" },
      timestamp: "2020-01-01T00:00:00Z",
    };
    for (const [field, value] of Object.entries(replacements)) {
      const records = readRawRecords(store, "s1");
      records[0][field] = value;
      rewriteRawRecords(store, "s1", records);
      assert.equal(transcripts.verifyChain("s1"), false, field);
    }
  });

  it("detects forged genesis prev_hash and wrong session_id, seq, or id", (t) => {
    const store = new MemStore(makeTempDir(t));
    const transcripts = new TranscriptStore(store);
    transcripts.append("s1", "user", "message", "one");

    const mutations: Array<[string, unknown]> = [
      ["prev_hash", "1".repeat(64)],
      ["session_id", "other"],
      ["seq", 2],
      ["id", "evt_000002"],
    ];
    for (const [field, value] of mutations) {
      const records = readRawRecords(store, "s1");
      records[0][field] = value;
      records[0].hash = canonicalHash(records[0]);
      rewriteRawRecords(store, "s1", records);
      assert.equal(transcripts.verifyChain("s1"), false, field);
    }
  });

  it("detects swapped, deleted, or duplicated lines", (t) => {
    const store = new MemStore(makeTempDir(t));
    const transcripts = new TranscriptStore(store);
    for (const text of ["one", "two", "three"]) {
      transcripts.append("s1", "user", "message", text);
    }
    assert.equal(transcripts.verifyChain("s1"), true);

    const mutations: Record<string, (records: Array<Record<string, unknown>>) => void> = {
      swap: (records) => {
        [records[0], records[1]] = [records[1], records[0]];
      },
      delete_middle: (records) => {
        records.splice(1, 1);
      },
      duplicate_last: (records) => {
        records.push({ ...records[records.length - 1] });
      },
      delete_genesis: (records) => {
        records.shift();
      },
    };
    for (const [name, mutate] of Object.entries(mutations)) {
      const records = readRawRecords(store, "s1");
      mutate(records);
      rewriteRawRecords(store, "s1", records);
      assert.equal(transcripts.verifyChain("s1"), false, name);
    }
  });

  it("detects corrupt, non-object, and schema-invalid lines", (t) => {
    const store = new MemStore(makeTempDir(t));
    const transcripts = new TranscriptStore(store);
    transcripts.append("s1", "user", "message", "one");
    transcripts.append("s1", "user", "message", "two");
    const filePath = path.join(store.transcriptsDir, "s1.jsonl");
    const originalLines = readFileSync(filePath, "utf8").split("\n");

    for (const corruptLine of [
      "{not json",
      "[]",
      "null",
      '"string"',
      "123",
      '{"id": "evt_000002", "seq": 2}',
      `${originalLines[0].slice(0, -1)},"extra":1}`,
    ]) {
      const lines = [...originalLines];
      lines[0] = corruptLine;
      writeFileSync(filePath, lines.join("\n"), "utf8");
      assert.equal(transcripts.verifyChain("s1"), false, corruptLine);
      assert.throws(() => transcripts.readSession("s1"), /Corrupt transcript line/);
    }
  });

  it("detects interior and trailing blank lines", (t) => {
    const store = new MemStore(makeTempDir(t));
    const transcripts = new TranscriptStore(store);
    transcripts.append("s1", "user", "message", "one");
    transcripts.append("s1", "user", "message", "two");
    const filePath = path.join(store.transcriptsDir, "s1.jsonl");
    const valid = readFileSync(filePath);

    writeFileSync(filePath, Buffer.concat([valid, Buffer.from("\n")]));
    assert.equal(transcripts.verifyChain("s1"), false);
    assert.throws(() => transcripts.readSession("s1"), /blank line/);

    writeFileSync(filePath, Buffer.concat([valid, Buffer.from("   \n")]));
    assert.equal(transcripts.verifyChain("s1"), false);
    assert.throws(() => transcripts.readSession("s1"), /blank line/);
  });

  it("detects truncated final lines and non-UTF-8 bytes", (t) => {
    const store = new MemStore(makeTempDir(t));
    const transcripts = new TranscriptStore(store);
    transcripts.append("s1", "user", "message", "complete");
    const filePath = path.join(store.transcriptsDir, "s1.jsonl");
    const raw = readFileSync(filePath);

    writeFileSync(filePath, raw.subarray(0, Math.floor(raw.length / 2)));
    assert.equal(transcripts.verifyChain("s1"), false);
    assert.throws(() => transcripts.readSession("s1"), /Corrupt transcript line/);

    writeFileSync(filePath, Buffer.concat([raw, Buffer.from([0xff, 0xfe, 0x0a])]));
    assert.equal(transcripts.verifyChain("s1"), false);
    assert.throws(() => transcripts.readSession("s1"), /UTF-8/);
    assert.throws(() => transcripts.append("s1", "user", "message", "after"), /UTF-8/);
    assert.deepEqual(readFileSync(filePath), Buffer.concat([raw, Buffer.from([0xff, 0xfe, 0x0a])]));
  });

  it("rejects appending to an unterminated tail without modifying the file", (t) => {
    const store = new MemStore(makeTempDir(t));
    const transcripts = new TranscriptStore(store);
    transcripts.append("s1", "user", "message", "one");
    transcripts.append("s1", "assistant", "message", "two");

    const filePath = path.join(store.transcriptsDir, "s1.jsonl");
    const terminated = readFileSync(filePath);
    assert.equal(terminated[terminated.length - 1], 0x0a);
    writeFileSync(filePath, terminated.subarray(0, terminated.length - 1));
    const unterminated = readFileSync(filePath);

    assert.throws(() => transcripts.append("s1", "user", "message", "three"), /newline-terminated/);
    assert.deepEqual(readFileSync(filePath), unterminated);
  });

  it("refuses to append to a tampered log without modifying it", (t) => {
    const store = new MemStore(makeTempDir(t));
    const transcripts = new TranscriptStore(store);
    transcripts.append("s1", "user", "message", "one");
    transcripts.append("s1", "user", "message", "two");

    const records = readRawRecords(store, "s1");
    records[0].content = "tampered";
    rewriteRawRecords(store, "s1", records);
    const filePath = path.join(store.transcriptsDir, "s1.jsonl");
    const tampered = readFileSync(filePath);

    assert.throws(() => transcripts.append("s1", "user", "message", "three"), /chain is invalid/);
    assert.deepEqual(readFileSync(filePath), tampered);
  });

  it("rejects symlinked transcripts and leaves targets untouched", { skip: !IS_POSIX }, (t) => {
    const root = makeTempDir(t);
    const store = new MemStore(root);
    const transcripts = new TranscriptStore(store);
    const outside = path.join(root, "outside.jsonl");
    writeFileSync(outside, "", "utf8");
    symlinkSync(outside, path.join(store.transcriptsDir, "evil.jsonl"));
    symlinkSync(path.join(root, "missing.jsonl"), path.join(store.transcriptsDir, "dangling.jsonl"));

    for (const sessionId of ["evil", "dangling"]) {
      assert.throws(() => transcripts.append(sessionId, "user", "message", "escape"), /symlink/);
      assert.throws(() => transcripts.readSession(sessionId), /symlink/);
      assert.equal(transcripts.verifyChain(sessionId), false);
      assert.ok(!transcripts.listSessions().includes(sessionId));
    }
    assert.equal(readFileSync(outside, "utf8"), "");
  });

  it("returns false from verifyChain for unreadable or non-file session paths", { skip: !IS_POSIX }, (t) => {
    const store = new MemStore(makeTempDir(t));
    const transcripts = new TranscriptStore(store);
    transcripts.append("locked", "user", "message", "secret");
    const filePath = path.join(store.transcriptsDir, "locked.jsonl");
    mkdirSync(path.join(store.transcriptsDir, "dir.jsonl"));

    assert.equal(transcripts.verifyChain("dir"), false);
    if (process.getuid?.() !== 0) {
      rmSync(filePath);
      writeFileSync(filePath, "{}\n", { mode: 0o000 });
      assert.equal(transcripts.verifyChain("locked"), false);
    }
  });
});

describe("TranscriptStore stats", () => {
  it("aggregates sessions, events, code-point chars, and estimated tokens", (t) => {
    const transcripts = makeStore(makeTempDir(t));
    assert.deepEqual(transcripts.stats(), {
      sessions: 0,
      events: 0,
      total_chars: 0,
      estimated_tokens: 0,
    });

    const contents: Record<string, string[]> = {
      s1: ["hello world", "你好，世界", "", "a🚀b"],
      s2: ["Use Pokémon Red 3 times!", "记忆"],
    };
    for (const [sessionId, texts] of Object.entries(contents)) {
      for (const text of texts) {
        transcripts.append(sessionId, "user", "message", text);
      }
    }

    const allTexts = Object.values(contents).flat();
    const expectedChars = allTexts.reduce((sum, text) => sum + Array.from(text).length, 0);
    const expectedTokens = allTexts.reduce((sum, text) => sum + estimateTokens(text), 0);
    const stats = transcripts.stats();
    assert.deepEqual(Object.keys(stats).sort(), [
      "estimated_tokens",
      "events",
      "sessions",
      "total_chars",
    ]);
    assert.deepEqual(stats, {
      sessions: 2,
      events: 6,
      total_chars: expectedChars,
      estimated_tokens: expectedTokens,
    });
    assert.equal(expectedChars, 45);
    assert.equal(Array.from("a🚀b").length, 3);
  });
});

describe("TranscriptStore concurrency and locking", () => {
  it("serializes mixed sync and async appends across instances without blocking the event loop", async (t) => {
    const store = new MemStore(makeTempDir(t));
    const stores = [new TranscriptStore(store), new TranscriptStore(store), new TranscriptStore(store)];
    const total = 45;

    const results = await Promise.all(
      Array.from({ length: total }, (_, index) => {
        const transcripts = stores[index % stores.length];
        const content = `writer-${index}`;
        if (index % 3 === 0) {
          return Promise.resolve().then(() =>
            transcripts.append("shared", "user", "message", content, { index }),
          );
        }
        return transcripts.appendAsync("shared", "user", "message", content, { index });
      }),
    );

    assert.equal(new Set(results.map((event) => event.seq)).size, total);
    const events = stores[0].readSession("shared");
    assert.deepEqual(
      events.map((event) => event.seq),
      Array.from({ length: total }, (_, index) => index + 1),
    );
    assert.deepEqual(
      events.map((event) => event.id),
      Array.from({ length: total }, (_, index) => `evt_${String(index + 1).padStart(6, "0")}`),
    );
    assert.equal(new Set(events.map((event) => event.content)).size, total);
    assert.equal(stores[0].verifyChain("shared"), true);
    assert.equal(stores[0].stats().events, total);
    assert.deepEqual(readdirSync(path.join(store.transcriptsDir, TRANSCRIPT_LOCKS_DIR)), []);
  });

  it("waits for an in-process async session lock holder and keeps lockfiles out of listSessions", async (t) => {
    const store = new MemStore(makeTempDir(t));
    const transcripts = new TranscriptStore(store);
    transcripts.append("locked", "user", "message", "first");
    const lockPath = transcripts.sessionLockPath("locked");

    await withFileLockAsync(lockPath, async () => {
      assert.deepEqual(transcripts.listSessions(), ["locked"]);
      assert.ok(existsSync(lockPath));
      await sleep(60);
    });

    const second = await transcripts.appendAsync("locked", "assistant", "message", "second");
    assert.equal(second.seq, 2);
    assert.equal(transcripts.verifyChain("locked"), true);
    assert.ok(!existsSync(lockPath));
  });

  it("serializes multi-process concurrent appends while readers verify the chain", async (t) => {
    const root = makeTempDir(t);
    const transcripts = makeStore(root);
    const processCount = 4;
    const perProcess = 10;

    const workerSource = `
import { MemStore } from ${JSON.stringify(COMPILED_STORE_URL)};
import { TranscriptStore } from ${JSON.stringify(COMPILED_TRANSCRIPTS_URL)};

const [root, sessionId, countRaw, workerId] = process.argv.slice(1);
const count = Number(countRaw);
const transcripts = new TranscriptStore(new MemStore(root));
for (let index = 0; index < count; index += 1) {
  const content = "process " + process.pid + " event " + index;
  const metadata = { pid: process.pid, index, workerId };
  if (index % 2 === 0) {
    transcripts.append(sessionId, "user", "message", content, metadata);
  } else {
    await transcripts.appendAsync(sessionId, "user", "message", content, metadata);
  }
}
`;

    const workers = Array.from({ length: processCount }, (_, workerId) =>
      spawnChild(t, workerSource, [root, "mp-shared", String(perProcess), String(workerId)]).done,
    );

    let observedReads = 0;
    let workersDone = false;
    void Promise.all(workers).then(() => {
      workersDone = true;
    });
    const deadline = Date.now() + 30_000;
    while (!workersDone && Date.now() < deadline) {
      if (transcripts.verifyChain("mp-shared")) {
        observedReads += 1;
      }
      await sleep(2);
    }

    const results = await Promise.all(workers);
    for (const res of results) {
      assert.equal(res.code, 0, res.stderr);
    }
    assert.ok(observedReads > 0);

    const events = transcripts.readSession("mp-shared");
    const total = processCount * perProcess;
    assert.deepEqual(
      events.map((event) => event.seq),
      Array.from({ length: total }, (_, index) => index + 1),
    );
    assert.equal(new Set(events.map((event) => event.content)).size, total);
    assert.equal(transcripts.verifyChain("mp-shared"), true);
    assert.equal(transcripts.stats().events, total);
    assert.deepEqual(readdirSync(path.join(transcripts.store.transcriptsDir, TRANSCRIPT_LOCKS_DIR)), []);
  });

  it("keeps the event loop responsive while appendAsync waits on a live child lock holder", async (t) => {
    const root = makeTempDir(t);
    const transcripts = makeStore(root);
    transcripts.append("shared", "user", "message", "first");
    const lockPath = transcripts.sessionLockPath("shared");
    const readyPath = path.join(root, "ready");

    const holder = spawnChild(
      t,
      `
import fs from "node:fs";
import { withFileLock } from ${JSON.stringify(COMPILED_STORE_URL)};
const [lockPath, readyPath] = process.argv.slice(1);
withFileLock(lockPath, () => {
  fs.writeFileSync(readyPath, "ready");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
});
`,
      [lockPath, readyPath],
    );
    const readyDeadline = Date.now() + 5_000;
    while (!existsSync(readyPath)) {
      assert.ok(Date.now() < readyDeadline, "timed out waiting for child lock holder");
      await sleep(10);
    }

    await assert.rejects(
      transcripts.appendAsync("shared", "user", "message", "rejected", undefined, { timeoutMs: 60 }),
      /Timed out/,
    );
    assert.ok(existsSync(lockPath), "must not unlink a live holder's lock on timeout");

    let timerFiredWhileWaiting = false;
    const timer = sleep(40).then(() => {
      timerFiredWhileWaiting = true;
    });
    const appended = await transcripts.appendAsync("shared", "assistant", "message", "after-holder", undefined, {
      timeoutMs: 5_000,
    });
    await timer;

    assert.equal(timerFiredWhileWaiting, true);
    assert.equal(appended.seq, 2);
    const res = await holder.done;
    assert.equal(res.code, 0, res.stderr);
    assert.equal(transcripts.verifyChain("shared"), true);
    assert.ok(!existsSync(lockPath));

    await assert.rejects(
      transcripts.appendAsync("other", "user", "message", "bad", undefined, { timeoutMs: -1 }),
      /timeoutMs/,
    );
    await assert.rejects(
      transcripts.appendAsync("other", "user", "message", "bad", undefined, { staleMs: 0 }),
      /staleMs/,
    );
    assert.ok(!transcripts.listSessions().includes("other"));
  });

  it("recovers from an orphaned session lock left by a crashed writer process", async (t) => {
    const root = makeTempDir(t);
    const transcripts = makeStore(root);
    const lockPath = transcripts.sessionLockPath("crash");

    const crashed = await spawnChild(
      t,
      `
import { withFileLock } from ${JSON.stringify(COMPILED_STORE_URL)};
const [lockPath] = process.argv.slice(1);
withFileLock(lockPath, () => {
  process.exit(1);
});
`,
      [lockPath],
    ).done;
    assert.equal(crashed.code, 1);
    assert.ok(existsSync(lockPath));

    const event = await transcripts.appendAsync("crash", "user", "message", "after-crash", undefined, {
      timeoutMs: 5_000,
    });
    assert.equal(event.seq, 1);
    assert.equal(transcripts.verifyChain("crash"), true);
    assert.ok(!existsSync(lockPath));
  });
});

describe("cross-language Python parity", () => {
  it("reads Python transcripts, extends them in TS, and passes Python verify_chain", (t) => {
    const python = resolvePython();
    const root = makeTempDir(t);

    const pyWritten = JSON.parse(
      runPython(
        python,
        [
          "import json, sys",
          "from pathlib import Path",
          "from mem.store import MemStore",
          "from mem.transcripts import TranscriptStore",
          "store = MemStore(Path(sys.argv[1]))",
          "transcripts = TranscriptStore(store)",
          "events = [",
          "    transcripts.append('py-moon', 'user', 'message', 'PokeCenter 在西边 🚀', {'step': 1, 'tags': ['路线', 'pokemon'], 'nested': {'b': 2, 'a': True}}),",
          "    transcripts.append('py-moon', 'assistant', 'tool_call', 'lookup()\\u2028next\\u2029', {'step': 2}),",
          "    transcripts.append('team:alpha', 'tool', 'tool_result', 'ledge=one-way', {'ok': True, 'items': [1, 2, 3]}),",
          "]",
          "print(json.dumps({",
          "    'sessions': transcripts.list_sessions(),",
          "    'hashes': {e.session_id + ':' + e.id: e.hash for e in events},",
          "    'chains': {s: transcripts.verify_chain(s) for s in transcripts.list_sessions()},",
          "    'stats': transcripts.stats(),",
          "}, ensure_ascii=False))",
        ].join("\n"),
        [root],
      ),
    ) as {
      sessions: string[];
      hashes: Record<string, string>;
      chains: Record<string, boolean>;
      stats: Record<string, number>;
    };

    const transcripts = makeStore(root);
    assert.deepEqual(transcripts.listSessions(), pyWritten.sessions);
    assert.deepEqual(
      Object.fromEntries(pyWritten.sessions.map((s) => [s, transcripts.verifyChain(s)])),
      pyWritten.chains,
    );
    for (const sessionId of pyWritten.sessions) {
      for (const event of transcripts.readSession(sessionId)) {
        const ref = `${event.session_id}:${event.id}`;
        assert.equal(event.hash, pyWritten.hashes[ref]);
        assert.equal(computeEventHash(event), pyWritten.hashes[ref]);
      }
    }
    assert.deepEqual(transcripts.stats(), pyWritten.stats);
    assert.equal(transcripts.stats().total_chars, 43);

    transcripts.append("py-moon", "assistant", "message", "Heading west from 月见山 🚀", {
      step: 3,
      correction: { from: "east", to: "west" },
    });
    transcripts.append("team:alpha", "user", "feedback", "确认\u2028完成", { correct: true });
    transcripts.append("ts-only", "system", "message", "纯 TS 事件", { origin: "ts", n: 7 });

    const tsStats = transcripts.stats();
    const pyVerified = JSON.parse(
      runPython(
        python,
        [
          "import json, sys",
          "from pathlib import Path",
          "from mem.store import MemStore",
          "from mem.transcripts import TranscriptStore",
          "store = MemStore(Path(sys.argv[1]))",
          "transcripts = TranscriptStore(store)",
          "sessions = transcripts.list_sessions()",
          "chains = {}",
          "for s in sessions:",
          "    events = transcripts.read_session(s)",
          "    chains[s] = {",
          "        'verified': transcripts.verify_chain(s),",
          "        'hashes': [e.hash for e in events],",
          "        'recomputed': [e.compute_hash() for e in events],",
          "        'refs_ok': all(transcripts.get_event(f'{s}:{e.id}').hash == e.hash for e in events),",
          "    }",
          "print(json.dumps({'sessions': sessions, 'chains': chains, 'stats': transcripts.stats()}, ensure_ascii=False))",
        ].join("\n"),
        [root],
      ),
    ) as {
      sessions: string[];
      chains: Record<
        string,
        { verified: boolean; hashes: string[]; recomputed: string[]; refs_ok: boolean }
      >;
      stats: Record<string, number>;
    };

    assert.deepEqual(pyVerified.sessions, ["py-moon", "team:alpha", "ts-only"]);
    assert.deepEqual(pyVerified.stats, tsStats);
    for (const sessionId of pyVerified.sessions) {
      const chain = pyVerified.chains[sessionId];
      const tsEvents = transcripts.readSession(sessionId);
      assert.equal(chain.verified, true, sessionId);
      assert.equal(chain.refs_ok, true, sessionId);
      assert.deepEqual(chain.hashes, tsEvents.map((event) => event.hash));
      assert.deepEqual(chain.recomputed, tsEvents.map((event) => computeEventHash(event)));
    }
  });
});
