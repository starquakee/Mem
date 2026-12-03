import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { describe, it, type TestContext } from "node:test";

import { DEFAULT_CONFIG, parseConfig, type MemConfig } from "../../src/config.js";
import { nowIso } from "../../src/models.js";
import {
  DEFAULT_MEMORY_MD,
  SCHEMA_VERSION,
  STORE_SUBDIRECTORIES,
  LockError,
  MemStore,
  SchemaVersionError,
  SnapshotNotFoundError,
  atomicWriteText,
  withFileLock,
  withFileLockAsync,
} from "../../src/store.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const COMPILED_STORE_URL = new URL("../../src/store.js", import.meta.url).href;
const IS_POSIX = process.platform !== "win32";

type TreeEntry = ["dir", ""] | ["file", Buffer] | ["symlink", string];

function makeTempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "mem-store-test-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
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

function resolvePython(): string {
  const candidates = [
    process.env.PYTHON,
    "python3",
    path.join(REPO_ROOT, ".venv", "bin", "python3"),
    "/opt/homebrew/bin/python3",
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    if (candidate.includes(path.sep) && !existsSync(candidate)) {
      continue;
    }
    const probe = spawnSync(
      candidate,
      ["-c", "import sys; assert sys.version_info >= (3, 11); import mem.store"],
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
  throw new Error("No Python >= 3.11 interpreter could import mem.store");
}

function runPython(python: string, script: string, args: string[] = [], input?: string): string {
  const proc = spawnSync(python, ["-c", script, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, PYTHONPATH: path.join(REPO_ROOT, "python", "src") },
    input,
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

async function waitForFile(target: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(target)) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${target}`);
    }
    await sleep(10);
  }
}

describe("MemStore layout and init", () => {
  it("creates the full .mem v1 layout with Python-compatible defaults", (t) => {
    const root = makeTempDir(t);
    const store = new MemStore(root);

    assert.equal(store.root, root);
    assert.equal(store.memDir, path.join(root, ".mem"));
    assert.equal(store.memDirName, ".mem");
    assert.equal(MemStore.SCHEMA_VERSION, SCHEMA_VERSION);
    assert.equal(SCHEMA_VERSION, 1);

    const manifestRaw = readFileSync(store.manifestPath, "utf8");
    const manifest = JSON.parse(manifestRaw) as Record<string, unknown>;
    assert.deepEqual(Object.keys(manifest).sort(), ["created_at", "schema_version"]);
    assert.equal(manifest.schema_version, 1);
    assert.match(manifest.created_at as string, /Z$/);
    assert.equal(
      manifestRaw,
      `${JSON.stringify({ created_at: manifest.created_at, schema_version: 1 }, null, 2)}\n`,
    );

    assert.deepEqual(JSON.parse(readFileSync(store.configPath, "utf8")), DEFAULT_CONFIG);
    assert.deepEqual(store.readConfig(), DEFAULT_CONFIG);
    assert.equal(readFileSync(store.memoryPath, "utf8"), DEFAULT_MEMORY_MD);
    assert.equal(DEFAULT_MEMORY_MD, "# Memory Index\n");
    assert.equal(store.memoryMdPath, store.memoryPath);

    for (const subdir of STORE_SUBDIRECTORIES) {
      assert.ok(statSync(path.join(store.memDir, subdir)).isDirectory(), subdir);
    }
    assert.equal(store.transcriptsDir, path.join(store.memDir, "transcripts"));
    assert.equal(store.notesDir, path.join(store.memDir, "notes"));
    assert.equal(store.wikiDir, path.join(store.memDir, "wiki"));
    assert.equal(store.runsDir, path.join(store.memDir, "runs"));
    assert.equal(store.snapshotsDir, path.join(store.memDir, "snapshots"));
  });

  it("supports custom relative mem_dir and rejects unsafe mem_dir values", (t) => {
    const root = makeTempDir(t);
    const store = new MemStore(root, "nested/custom-memory");
    assert.equal(store.memDir, path.join(root, "nested", "custom-memory"));
    assert.ok(statSync(path.join(store.memDir, "manifest.json")).isFile());
    assert.ok(!existsSync(path.join(root, ".mem")));

    for (const bad of ["", "   ", ".", "..", "../escape", "a/../b", "/abs/mem", "a\\b", "bad\0dir"]) {
      assert.throws(() => new MemStore(root, bad), /mem_dir/, JSON.stringify(bad));
    }
  });

  it("is idempotent and preserves existing config, memory, notes, and manifest", (t) => {
    const root = makeTempDir(t);
    const store = new MemStore(root);
    const custom = parseConfig({ max_context_lines: 42, prompt_profile: "guided" });
    store.writeConfig(custom);
    writeFileSync(store.memoryPath, "# Memory Index\n- [[mt-moon]]\n", "utf8");
    writeFileSync(path.join(store.notesDir, "keep.md"), "keep me", "utf8");
    const originalManifest = readFileSync(store.manifestPath, "utf8");

    store.init();
    const reopened = new MemStore(root);
    reopened.init();

    assert.equal(readFileSync(reopened.manifestPath, "utf8"), originalManifest);
    assert.deepEqual(reopened.readConfig(), custom);
    assert.equal(readFileSync(reopened.memoryPath, "utf8"), "# Memory Index\n- [[mt-moon]]\n");
    assert.equal(readFileSync(path.join(reopened.notesDir, "keep.md"), "utf8"), "keep me");
  });

  it("recreates missing pieces without overwriting existing files", (t) => {
    const root = makeTempDir(t);
    const store = new MemStore(root);
    writeFileSync(store.memoryPath, "# Memory Index\n- custom\n", "utf8");
    rmSync(store.configPath);
    writeFileSync(path.join(store.notesDir, "note.md"), "note", "utf8");
    rmdirSync(store.wikiDir);

    store.init();

    assert.deepEqual(store.readConfig(), DEFAULT_CONFIG);
    assert.equal(readFileSync(path.join(store.notesDir, "note.md"), "utf8"), "note");
    assert.ok(statSync(store.wikiDir).isDirectory());
    assert.equal(readFileSync(store.memoryPath, "utf8"), "# Memory Index\n- custom\n");
  });

  it("rejects unsupported schema versions without mutating the store", (t) => {
    const root = makeTempDir(t);
    const store = new MemStore(root);

    for (const badVersion of [0, 2, 99, -1, "1", true, false, null]) {
      writeFileSync(
        store.manifestPath,
        JSON.stringify({ schema_version: badVersion, created_at: "2026-12-03T00:00:00Z" }),
        "utf8",
      );
      rmSync(store.memoryPath, { force: true });

      assert.throws(() => store.init(), SchemaVersionError);
      assert.throws(() => new MemStore(root), SchemaVersionError);
      assert.ok(!existsSync(store.memoryPath));
    }
  });

  it("rejects corrupt or non-object manifests", (t) => {
    const root = makeTempDir(t);
    const store = new MemStore(root);
    for (const badManifest of ["{not json", "[]", '"text"', "{}"]) {
      writeFileSync(store.manifestPath, badManifest, "utf8");
      assert.throws(() => store.init(), SchemaVersionError, badManifest);
    }
  });

  it("round-trips custom config and rejects incomplete or invalid configs", (t) => {
    const root = makeTempDir(t);
    const store = new MemStore(root);
    assert.deepEqual(store.readConfig(), DEFAULT_CONFIG);

    const custom: MemConfig = {
      max_context_lines: 80,
      max_context_bytes: 8192,
      prompt_profile: "guided",
      borges_ratio_warn: 0.65,
    };
    store.writeConfig(custom);

    assert.deepEqual(store.readConfig(), custom);
    assert.deepEqual(JSON.parse(readFileSync(store.configPath, "utf8")), custom);
    assert.deepEqual(new MemStore(root).readConfig(), custom);

    assert.throws(
      () => store.writeConfig({ max_context_lines: 10 } as unknown as MemConfig),
      /max_context_bytes/,
    );
    assert.throws(() => store.writeConfig({ ...custom, borges_ratio_warn: 0 }), /borges_ratio_warn/);
  });
});

describe("atomicWriteText", () => {
  it("creates and replaces UTF-8 files without leaving temp files", (t) => {
    const dir = makeTempDir(t);
    const target = path.join(dir, "MEMORY.md");
    atomicWriteText(target, "# Memory Index\n你好，Mt. Moon 🚀\n");
    assert.equal(readFileSync(target, "utf8"), "# Memory Index\n你好，Mt. Moon 🚀\n");

    atomicWriteText(target, "short\n");
    assert.deepEqual(readFileSync(target), Buffer.from("short\n"));
    assert.deepEqual(readdirSync(dir), ["MEMORY.md"]);
  });

  it("creates missing parent directories and supports the MemStore static helper", (t) => {
    const dir = makeTempDir(t);
    const nested = path.join(dir, "nested", "deep", "note.md");
    MemStore.atomicWriteText(nested, "body");
    assert.equal(readFileSync(nested, "utf8"), "body");
  });

  it("preserves existing file permissions on POSIX", { skip: !IS_POSIX }, (t) => {
    const dir = makeTempDir(t);
    const target = path.join(dir, "secret.md");
    writeFileSync(target, "old", { encoding: "utf8", mode: 0o640 });
    chmodSync(target, 0o640);
    atomicWriteText(target, "new");
    assert.equal(statSync(target).mode & 0o777, 0o640);
    assert.equal(readFileSync(target, "utf8"), "new");
  });

  it("preserves the original target and removes temp files when rename fails", (t) => {
    const dir = makeTempDir(t);
    const target = path.join(dir, "MEMORY.md");
    mkdirSync(target);
    writeFileSync(path.join(target, "keep.txt"), "original", "utf8");

    assert.throws(() => atomicWriteText(target, "corrupted"));

    assert.deepEqual(readdirSync(dir), ["MEMORY.md"]);
    assert.deepEqual(readdirSync(target), ["keep.txt"]);
    assert.equal(readFileSync(path.join(target, "keep.txt"), "utf8"), "original");
  });

  it("rejects non-string input without touching disk", (t) => {
    const dir = makeTempDir(t);
    const target = path.join(dir, "x.md");
    for (const bad of [123, null, undefined, {}, ["a"]]) {
      assert.throws(() => atomicWriteText(target, bad as unknown as string), /text/);
    }
    assert.ok(!existsSync(target));
  });
});

describe("snapshots", () => {
  it("copies only MEMORY.md, notes/, and wiki/ (including nested and empty dirs)", (t) => {
    const root = makeTempDir(t);
    const store = new MemStore(root);
    writeFileSync(store.memoryPath, "# Memory Index\n- [[route]]\n", "utf8");
    writeFileSync(path.join(store.notesDir, "note-a.md"), "note a", "utf8");
    mkdirSync(path.join(store.notesDir, "nested"));
    writeFileSync(path.join(store.notesDir, "nested", "note-b.md"), "note b", "utf8");
    mkdirSync(path.join(store.notesDir, "empty"));
    writeFileSync(path.join(store.wikiDir, "index.md"), "# Wiki\n", "utf8");
    writeFileSync(path.join(store.wikiDir, "route.md"), "[[route]]", "utf8");
    writeFileSync(path.join(store.transcriptsDir, "sess-1.jsonl"), '{"seq": 1}\n', "utf8");
    writeFileSync(path.join(store.runsDir, "run-1.json"), '{"run_id": "run-1"}\n', "utf8");

    const snapDir = store.createSnapshot("run-1");

    assert.equal(snapDir, path.join(store.snapshotsDir, "run-1"));
    assert.deepEqual(readFileSync(path.join(snapDir, "MEMORY.md")), readFileSync(store.memoryPath));
    assert.deepEqual(snapshotTree(path.join(snapDir, "notes")), snapshotTree(store.notesDir));
    assert.deepEqual(snapshotTree(path.join(snapDir, "wiki")), snapshotTree(store.wikiDir));
    assert.deepEqual(readdirSync(snapDir).sort(), ["MEMORY.md", "notes", "wiki"]);
    assert.deepEqual(readdirSync(store.snapshotsDir), ["run-1"]);
  });

  it("refuses to overwrite an existing snapshot or symlink", { skip: !IS_POSIX }, (t) => {
    const root = makeTempDir(t);
    const store = new MemStore(root);
    writeFileSync(store.memoryPath, "before\n", "utf8");
    store.createSnapshot("run-1");
    writeFileSync(store.memoryPath, "after\n", "utf8");

    assert.throws(() => store.createSnapshot("run-1"), { code: "EEXIST" });
    assert.equal(
      readFileSync(path.join(store.snapshotsDir, "run-1", "MEMORY.md"), "utf8"),
      "before\n",
    );

    const outside = path.join(root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, path.join(store.snapshotsDir, "linked"), "dir");
    assert.throws(() => store.createSnapshot("linked"), { code: "EEXIST" });
    assert.deepEqual(readdirSync(store.snapshotsDir).sort(), ["linked", "run-1"]);
    assert.deepEqual(readdirSync(outside), []);
  });

  it("refuses symlinked live layers without leaving partial snapshots", { skip: !IS_POSIX }, (t) => {
    const root = makeTempDir(t);
    const store = new MemStore(root);
    const outside = path.join(root, "outside-notes");
    mkdirSync(outside);
    rmSync(store.notesDir, { recursive: true });
    symlinkSync(outside, store.notesDir, "dir");

    assert.throws(() => store.createSnapshot("run-sym-refuse"), /symlink/);
    assert.deepEqual(readdirSync(store.snapshotsDir), []);
    assert.deepEqual(readdirSync(outside), []);
  });

  it("preserves symlinks and empty directories inside snapshots on POSIX", { skip: !IS_POSIX }, (t) => {
    const root = makeTempDir(t);
    const store = new MemStore(root);
    writeFileSync(path.join(store.notesDir, "target.md"), "target", "utf8");
    symlinkSync("target.md", path.join(store.notesDir, "link.md"));
    mkdirSync(path.join(store.notesDir, "empty"));
    store.createSnapshot("run-sym");

    rmSync(path.join(store.notesDir, "link.md"));
    rmdirSync(path.join(store.notesDir, "empty"));
    store.restoreSnapshot("run-sym");

    assert.ok(lstatSync(path.join(store.notesDir, "link.md")).isSymbolicLink());
    assert.equal(readlinkSync(path.join(store.notesDir, "link.md")), "target.md");
    assert.ok(statSync(path.join(store.notesDir, "empty")).isDirectory());
  });

  it("restores exact mutable state, deletes post-snapshot files, and leaves other layers untouched", (t) => {
    const root = makeTempDir(t);
    const store = new MemStore(root);
    writeFileSync(store.memoryPath, "# Memory Index\n- [[old]]\n", "utf8");
    writeFileSync(path.join(store.notesDir, "keep.md"), "original keep", "utf8");
    writeFileSync(path.join(store.notesDir, "delete.md"), "delete me", "utf8");
    mkdirSync(path.join(store.notesDir, "nested"));
    writeFileSync(path.join(store.notesDir, "nested", "deep.md"), "deep", "utf8");
    writeFileSync(path.join(store.wikiDir, "index.md"), "# Wiki\n- old\n", "utf8");
    writeFileSync(path.join(store.wikiDir, "page.md"), "page body", "utf8");
    const originalMutable = {
      "MEMORY.md": readFileSync(store.memoryPath),
      notes: snapshotTree(store.notesDir),
      wiki: snapshotTree(store.wikiDir),
    };

    store.createSnapshot("run-1");

    writeFileSync(store.memoryPath, "# Memory Index\n- [[new]]\n", "utf8");
    writeFileSync(path.join(store.notesDir, "keep.md"), "mutated keep", "utf8");
    rmSync(path.join(store.notesDir, "delete.md"));
    rmSync(path.join(store.notesDir, "nested"), { recursive: true });
    writeFileSync(path.join(store.notesDir, "added.md"), "post-snapshot note", "utf8");
    mkdirSync(path.join(store.notesDir, "new-dir"));
    writeFileSync(path.join(store.notesDir, "new-dir", "extra.md"), "extra", "utf8");
    rmSync(path.join(store.wikiDir, "page.md"));
    writeFileSync(path.join(store.wikiDir, "index.md"), "# Wiki\n- new\n", "utf8");
    writeFileSync(path.join(store.wikiDir, "extra.md"), "extra wiki", "utf8");

    writeFileSync(path.join(store.transcriptsDir, "sess-1.jsonl"), '{"seq": 1}\n', "utf8");
    writeFileSync(path.join(store.runsDir, "run-1.json"), '{"status": "completed"}\n', "utf8");
    const updatedConfig = parseConfig({ max_context_lines: 99 });
    store.writeConfig(updatedConfig);

    store.restoreSnapshot("run-1");

    assert.deepEqual(readFileSync(store.memoryPath), originalMutable["MEMORY.md"]);
    assert.deepEqual(snapshotTree(store.notesDir), originalMutable.notes);
    assert.deepEqual(snapshotTree(store.wikiDir), originalMutable.wiki);
    assert.ok(!existsSync(path.join(store.notesDir, "added.md")));
    assert.ok(!existsSync(path.join(store.notesDir, "new-dir")));
    assert.ok(!existsSync(path.join(store.wikiDir, "extra.md")));

    assert.equal(readFileSync(path.join(store.transcriptsDir, "sess-1.jsonl"), "utf8"), '{"seq": 1}\n');
    assert.ok(statSync(path.join(store.runsDir, "run-1.json")).isFile());
    assert.deepEqual(store.readConfig(), updatedConfig);
    assert.ok(statSync(path.join(store.snapshotsDir, "run-1")).isDirectory());
    assert.ok(!readdirSync(store.memDir).some((name) => name.startsWith(".restore-")));
  });

  it("restores empty notes/ and wiki/ directories", (t) => {
    const root = makeTempDir(t);
    const store = new MemStore(root);
    store.createSnapshot("run-empty");
    writeFileSync(path.join(store.notesDir, "new.md"), "note", "utf8");
    writeFileSync(path.join(store.wikiDir, "new.md"), "wiki", "utf8");

    store.restoreSnapshot("run-empty");

    assert.ok(statSync(store.notesDir).isDirectory());
    assert.deepEqual(readdirSync(store.notesDir), []);
    assert.ok(statSync(store.wikiDir).isDirectory());
    assert.deepEqual(readdirSync(store.wikiDir), []);
  });

  it("throws SnapshotNotFoundError for missing, incomplete, or symlinked snapshots", { skip: !IS_POSIX }, (t) => {
    const root = makeTempDir(t);
    const store = new MemStore(root);
    assert.throws(() => store.restoreSnapshot("missing-run"), SnapshotNotFoundError);

    writeFileSync(store.memoryPath, "live content\n", "utf8");
    const broken = path.join(store.snapshotsDir, "broken");
    mkdirSync(broken);
    writeFileSync(path.join(broken, "MEMORY.md"), "snapshot content\n", "utf8");
    mkdirSync(path.join(broken, "notes"));
    assert.throws(() => store.restoreSnapshot("broken"), /incomplete/);
    assert.ok(!readdirSync(store.memDir).some((name) => name.startsWith(".restore-")));

    const linked = path.join(store.snapshotsDir, "linked");
    symlinkSync(broken, linked, "dir");
    assert.throws(() => store.restoreSnapshot("linked"), SnapshotNotFoundError);
    assert.equal(readFileSync(store.memoryPath, "utf8"), "live content\n");
  });

  it("rejects unsafe run_id values on create, restore, and snapshotPath", (t) => {
    const root = makeTempDir(t);
    const store = new MemStore(root);
    for (const bad of ["", " ", ".", "..", "../escape", "a/b", "a\\b", "bad\0id"]) {
      assert.throws(() => store.createSnapshot(bad), /run_id/, JSON.stringify(bad));
      assert.throws(() => store.restoreSnapshot(bad), /run_id/, JSON.stringify(bad));
      assert.throws(() => store.snapshotPath(bad), /run_id/, JSON.stringify(bad));
    }
  });
});

describe("withFileLock", () => {
  const CONTENTION_CHILD = `
import fs from "node:fs";
import { withFileLock } from ${JSON.stringify(COMPILED_STORE_URL)};

const [lockPath, statePath, workerId, iterationsRaw] = process.argv.slice(1);
const iterations = Number(iterationsRaw);
const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

for (let i = 0; i < iterations; i += 1) {
  withFileLock(lockPath, () => {
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    if (state.active !== 0) {
      throw new Error("Mutual exclusion violated: active=" + state.active);
    }
    state.active += 1;
    state.maxActive = Math.max(state.maxActive, state.active);
    fs.writeFileSync(statePath, JSON.stringify(state));
    wait(15);
    const inside = JSON.parse(fs.readFileSync(statePath, "utf8"));
    inside.active -= 1;
    inside.count += 1;
    inside.workers.push(workerId);
    fs.writeFileSync(statePath, JSON.stringify(inside));
  }, { timeoutMs: 20000 });
}
`;

  it("writes {pid, created_at}, returns fn result, and releases the lock", (t) => {
    const dir = makeTempDir(t);
    const lockPath = path.join(dir, "nested", ".dream.lock");
    const result = withFileLock(lockPath, () => {
      const record = JSON.parse(readFileSync(lockPath, "utf8")) as Record<string, unknown>;
      assert.equal(record.pid, process.pid);
      assert.match(record.created_at as string, /Z$/);
      return 42;
    });
    assert.equal(result, 42);
    assert.ok(!existsSync(lockPath));
  });

  it("serializes critical sections across spawned child processes", async (t) => {
    const dir = makeTempDir(t);
    const lockPath = path.join(dir, ".dream.lock");
    const statePath = path.join(dir, "state.json");
    writeFileSync(statePath, JSON.stringify({ active: 0, maxActive: 0, count: 0, workers: [] }));

    const workers = ["w1", "w2", "w3", "w4"];
    const results = await Promise.all(
      workers.map((id) => spawnChild(t, CONTENTION_CHILD, [lockPath, statePath, id, "3"]).done),
    );
    for (const res of results) {
      assert.equal(res.code, 0, res.stderr);
    }

    const state = JSON.parse(readFileSync(statePath, "utf8")) as {
      active: number;
      maxActive: number;
      count: number;
      workers: string[];
    };
    assert.equal(state.active, 0);
    assert.equal(state.maxActive, 1);
    assert.equal(state.count, 12);
    assert.equal(state.workers.length, 12);
    for (const id of workers) {
      assert.equal(state.workers.filter((w) => w === id).length, 3);
    }
    assert.ok(!existsSync(lockPath));
  });

  it("times out with LockError against a live child holder without unlinking its lock, then acquires after release", async (t) => {
    const dir = makeTempDir(t);
    const lockPath = path.join(dir, ".dream.lock");
    const readyPath = path.join(dir, "ready");
    const holder = spawnChild(
      t,
      `
import fs from "node:fs";
import { withFileLock } from ${JSON.stringify(COMPILED_STORE_URL)};
const [lockPath, readyPath] = process.argv.slice(1);
withFileLock(lockPath, () => {
  fs.writeFileSync(readyPath, "ready");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
});
`,
      [lockPath, readyPath],
    );
    await waitForFile(readyPath);

    const started = Date.now();
    assert.throws(() => withFileLock(lockPath, () => "stolen", { timeoutMs: 120 }), LockError);
    assert.ok(Date.now() - started >= 110);
    assert.ok(existsSync(lockPath), "live holder's lock must not be unlinked on timeout");

    const acquired = withFileLock(lockPath, () => "after-release", { timeoutMs: 5_000 });
    assert.equal(acquired, "after-release");
    assert.ok(!existsSync(lockPath));
    const res = await holder.done;
    assert.equal(res.code, 0, res.stderr);
  });

  it("reclaims a crashed child's orphaned lock while waiting", async (t) => {
    const dir = makeTempDir(t);
    const lockPath = path.join(dir, ".dream.lock");
    const readyPath = path.join(dir, "ready");
    const crasher = spawnChild(
      t,
      `
import fs from "node:fs";
import { withFileLock } from ${JSON.stringify(COMPILED_STORE_URL)};
const [lockPath, readyPath] = process.argv.slice(1);
withFileLock(lockPath, () => {
  fs.writeFileSync(readyPath, "ready");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
  process.exit(1);
});
`,
      [lockPath, readyPath],
    );
    await waitForFile(readyPath);

    // Async waiting keeps the event loop free to reap our own crashed child;
    // a zombie PID still answers process.kill(pid, 0) until SIGCHLD is handled.
    const value = await withFileLockAsync(
      lockPath,
      () => "recovered",
      { timeoutMs: 5_000, staleMs: 60_000 },
    );
    assert.equal(value, "recovered");
    assert.ok(!existsSync(lockPath));
    const res = await crasher.done;
    assert.equal(res.code, 1);
  });

  it("reclaims a crashed own child's lock during a synchronous withFileLock wait", async (t) => {
    const dir = makeTempDir(t);
    const lockPath = path.join(dir, ".dream.lock");
    const readyPath = path.join(dir, "ready");
    const crasher = spawnChild(
      t,
      `
import fs from "node:fs";
import { withFileLock } from ${JSON.stringify(COMPILED_STORE_URL)};
const [lockPath, readyPath] = process.argv.slice(1);
withFileLock(lockPath, () => {
  fs.writeFileSync(readyPath, "ready");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
  process.exit(1);
});
`,
      [lockPath, readyPath],
    );
    await waitForFile(readyPath);

    const started = Date.now();
    const value = withFileLock(lockPath, () => "sync-recovered", {
      timeoutMs: 5_000,
      staleMs: 60_000,
    });
    const elapsed = Date.now() - started;
    assert.equal(value, "sync-recovered");
    assert.ok(elapsed >= 100, `expected to wait for child crash, waited ${elapsed}ms`);
    assert.ok(elapsed < 4_000, `expected zombie reclaim before timeout, waited ${elapsed}ms`);
    assert.ok(!existsSync(lockPath));
    const res = await crasher.done;
    assert.equal(res.code, 1);
  });

  it("reclaims an already-dead child PID immediately even when staleMs is large", async (t) => {
    const dir = makeTempDir(t);
    const lockPath = path.join(dir, ".dream.lock");
    const res = await spawnChild(
      t,
      `
import { withFileLock } from ${JSON.stringify(COMPILED_STORE_URL)};
withFileLock(process.argv.slice(1)[0], () => {
  process.exit(0);
});
`,
      [lockPath],
    ).done;
    assert.equal(res.code, 0, res.stderr);
    assert.ok(existsSync(lockPath));

    const orphaned = JSON.parse(readFileSync(lockPath, "utf8")) as { pid: number };
    assert.notEqual(orphaned.pid, process.pid);
    assert.throws(() => process.kill(orphaned.pid, 0), { code: "ESRCH" });

    const value = withFileLock(lockPath, () => "reclaimed", { timeoutMs: 1_000, staleMs: 60_000 });
    assert.equal(value, "reclaimed");
    assert.ok(!existsSync(lockPath));
  });

  it("reclaims stale live-PID locks by created_at or mtime but never fresh live locks", (t) => {
    const dir = makeTempDir(t);
    const lockPath = path.join(dir, ".dream.lock");
    const freshRaw = `${JSON.stringify({ pid: process.pid, created_at: nowIso() })}\n`;
    writeFileSync(lockPath, freshRaw);

    assert.throws(
      () => withFileLock(lockPath, () => "no", { timeoutMs: 80, staleMs: 30_000 }),
      LockError,
    );
    assert.equal(readFileSync(lockPath, "utf8"), freshRaw);

    const old = new Date(Date.now() - 60_000);
    writeFileSync(
      lockPath,
      `${JSON.stringify({ pid: process.pid, created_at: old.toISOString() })}\n`,
    );
    utimesSync(lockPath, old, old);
    assert.equal(
      withFileLock(lockPath, () => "stale-created-at", { timeoutMs: 500, staleMs: 1_000 }),
      "stale-created-at",
    );

    writeFileSync(lockPath, `${JSON.stringify({ pid: process.pid })}\n`);
    utimesSync(lockPath, old, old);
    assert.equal(
      withFileLock(lockPath, () => "stale-mtime", { timeoutMs: 500, staleMs: 1_000 }),
      "stale-mtime",
    );
    assert.ok(!existsSync(lockPath));
  });

  it("honors a refreshed mtime heartbeat instead of reclaiming by old created_at alone", (t) => {
    const dir = makeTempDir(t);
    const lockPath = path.join(dir, ".dream.lock");
    const oldCreatedAt = new Date(Date.now() - 60_000).toISOString();
    const raw = `${JSON.stringify({ pid: process.pid, created_at: oldCreatedAt })}\n`;
    writeFileSync(lockPath, raw);

    const fresh = new Date();
    utimesSync(lockPath, fresh, fresh);
    assert.throws(
      () => withFileLock(lockPath, () => "stolen", { timeoutMs: 80, staleMs: 1_000 }),
      LockError,
    );
    assert.equal(readFileSync(lockPath, "utf8"), raw);

    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);
    assert.equal(
      withFileLock(lockPath, () => "reclaimed", { timeoutMs: 500, staleMs: 1_000 }),
      "reclaimed",
    );
    assert.ok(!existsSync(lockPath));

    const justCreated = `${JSON.stringify({ pid: process.pid, created_at: nowIso() })}\n`;
    writeFileSync(lockPath, justCreated);
    utimesSync(lockPath, old, old);
    assert.throws(
      () => withFileLock(lockPath, () => "stolen", { timeoutMs: 80, staleMs: 1_000 }),
      LockError,
    );
    assert.equal(readFileSync(lockPath, "utf8"), justCreated);
  });

  it("ignores future created_at clock skew when mtime is already stale", (t) => {
    const dir = makeTempDir(t);
    const lockPath = path.join(dir, ".dream.lock");
    const future = new Date(Date.now() + 300_000).toISOString();
    const old = new Date(Date.now() - 60_000);
    writeFileSync(lockPath, `${JSON.stringify({ pid: process.pid, created_at: future })}\n`);
    utimesSync(lockPath, old, old);

    assert.equal(
      withFileLock(lockPath, () => "skew-reclaimed", { timeoutMs: 500, staleMs: 1_000 }),
      "skew-reclaimed",
    );
    assert.ok(!existsSync(lockPath));
  });

  it("does not steal a partially written fresh lock, but reclaims an aged corrupt lock", (t) => {
    const dir = makeTempDir(t);
    const lockPath = path.join(dir, ".dream.lock");
    writeFileSync(lockPath, "");

    assert.throws(
      () => withFileLock(lockPath, () => "no", { timeoutMs: 60, staleMs: 30_000 }),
      LockError,
    );
    assert.equal(readFileSync(lockPath, "utf8"), "");

    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);
    assert.equal(
      withFileLock(lockPath, () => "corrupt-reclaimed", { timeoutMs: 500, staleMs: 1_000 }),
      "corrupt-reclaimed",
    );
    assert.ok(!existsSync(lockPath));
  });

  it("does not unlink a replacement lock file on release (inode/content identity guard)", (t) => {
    const dir = makeTempDir(t);
    const lockPath = path.join(dir, ".dream.lock");
    const replacement = `${JSON.stringify({ pid: process.pid, created_at: nowIso() })}\n`;

    withFileLock(lockPath, () => {
      const other = path.join(dir, "other.lock");
      writeFileSync(other, replacement);
      renameSync(other, lockPath);
    });

    assert.ok(existsSync(lockPath));
    assert.equal(readFileSync(lockPath, "utf8"), replacement);
  });

  it("does not unlink a same-size replacement lock even if the filesystem recycles its inode", (t) => {
    const dir = makeTempDir(t);
    const lockPath = path.join(dir, ".dream.lock");
    let ownedIno = 0;
    let ownedSize = 0;
    let replacement = "";
    let replacementIno = 0;

    withFileLock(lockPath, () => {
      const ownedStat = statSync(lockPath);
      ownedIno = ownedStat.ino;
      ownedSize = ownedStat.size;

      // Linux ext4/tmpfs immediately recycles the freed inode; macOS APFS does not.
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const candidate = `${JSON.stringify({ pid: process.pid, created_at: nowIso() })}\n`;
        const other = path.join(dir, `replacement-${attempt}.lock`);
        writeFileSync(other, candidate);
        rmSync(lockPath);
        renameSync(other, lockPath);
        replacement = candidate;
        replacementIno = statSync(lockPath).ino;
        if (replacementIno === ownedIno) {
          break;
        }
      }
    });

    assert.ok(replacement.length > 0);
    assert.equal(statSync(lockPath).size, ownedSize);
    assert.ok(existsSync(lockPath), "release must not unlink a same-size replacement lock");
    assert.equal(readFileSync(lockPath, "utf8"), replacement);
  });

  it("always releases on synchronous and asynchronous exceptions", async (t) => {
    const dir = makeTempDir(t);
    const lockPath = path.join(dir, ".dream.lock");

    assert.throws(
      () =>
        withFileLock(lockPath, () => {
          throw new Error("sync boom");
        }),
      /sync boom/,
    );
    assert.ok(!existsSync(lockPath));

    await assert.rejects(
      withFileLockAsync(lockPath, async () => {
        await sleep(5);
        throw new Error("async boom");
      }),
      /async boom/,
    );
    assert.ok(!existsSync(lockPath));
  });

  it("supports async critical sections via withFileLockAsync and thenable returns from withFileLock", async (t) => {
    const dir = makeTempDir(t);
    const lockPath = path.join(dir, ".dream.lock");
    let active = 0;
    let maxActive = 0;
    let count = 0;

    await Promise.all(
      Array.from({ length: 8 }, () =>
        withFileLockAsync(lockPath, async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await sleep(5);
          active -= 1;
          count += 1;
        }),
      ),
    );

    assert.equal(count, 8);
    assert.equal(maxActive, 1);
    assert.ok(!existsSync(lockPath));

    const pending = withFileLock(lockPath, async () => {
      await sleep(30);
      return "thenable-ok";
    });
    assert.ok(existsSync(lockPath), "async fn passed to withFileLock must hold lock until settled");
    assert.equal(await pending, "thenable-ok");
    assert.ok(!existsSync(lockPath));
  });

  it("rejects invalid lock options and non-file lock paths", (t) => {
    const dir = makeTempDir(t);
    const lockPath = path.join(dir, ".dream.lock");
    assert.throws(() => withFileLock(lockPath, () => 1, { timeoutMs: -1 }), /timeoutMs/);
    assert.throws(() => withFileLock(lockPath, () => 1, { staleMs: 0 }), /staleMs/);
    assert.ok(!existsSync(lockPath));

    mkdirSync(lockPath);
    assert.throws(() => withFileLock(lockPath, () => 1, { timeoutMs: 50 }), LockError);
    assert.ok(statSync(lockPath).isDirectory());
  });
});

describe("cross-language Python parity", () => {
  it("matches Python manifest/config formatting and round-trips snapshots across Python and TS", (t) => {
    const python = resolvePython();
    const root = makeTempDir(t);

    runPython(
      python,
      [
        "import sys",
        "from pathlib import Path",
        "from mem.config import MemConfig",
        "from mem.store import MemStore",
        "store = MemStore(Path(sys.argv[1]))",
        "store.write_config(MemConfig(max_context_lines=42, prompt_profile='guided', borges_ratio_warn=0.65))",
        "store.memory_path.write_text('# Memory Index\\n- [[py-route]]\\n', encoding='utf-8')",
        "(store.notes_dir / 'py-note.md').write_text('python note', encoding='utf-8')",
        "(store.wiki_dir / 'py-route.md').write_text('walk west', encoding='utf-8')",
        "store.create_snapshot('py-run')",
      ].join("\n"),
      [root],
    );

    const store = new MemStore(root);
    const expectedConfig = parseConfig({
      max_context_lines: 42,
      prompt_profile: "guided",
      borges_ratio_warn: 0.65,
    });
    assert.deepEqual(store.readConfig(), expectedConfig);
    assert.equal(readFileSync(store.memoryPath, "utf8"), "# Memory Index\n- [[py-route]]\n");

    const formatting = JSON.parse(
      runPython(
        python,
        [
          "import json, sys",
          "from pathlib import Path",
          "mem = Path(sys.argv[1])",
          "out = {}",
          "for name in ('manifest.json', 'config.json'):",
          "    raw = (mem / name).read_text(encoding='utf-8')",
          "    canonical = json.dumps(json.loads(raw), indent=2, sort_keys=True, ensure_ascii=False) + '\\n'",
          "    out[name] = raw == canonical",
          "print(json.dumps(out))",
        ].join("\n"),
        [store.memDir],
      ),
    ) as Record<string, boolean>;
    assert.deepEqual(formatting, { "manifest.json": true, "config.json": true });

    writeFileSync(store.memoryPath, "# Memory Index\n- [[ts-mutation]]\n", "utf8");
    writeFileSync(path.join(store.notesDir, "post.md"), "delete on restore", "utf8");
    rmSync(path.join(store.wikiDir, "py-route.md"));
    store.restoreSnapshot("py-run");

    assert.equal(readFileSync(store.memoryPath, "utf8"), "# Memory Index\n- [[py-route]]\n");
    assert.ok(!existsSync(path.join(store.notesDir, "post.md")));
    assert.equal(readFileSync(path.join(store.wikiDir, "py-route.md"), "utf8"), "walk west");

    store.writeConfig(parseConfig({ max_context_lines: 77 }));
    writeFileSync(store.memoryPath, "# Memory Index\n- [[ts-page]]\n", "utf8");
    writeFileSync(path.join(store.notesDir, "ts-note.md"), "ts note", "utf8");
    store.createSnapshot("ts-run");

    writeFileSync(store.memoryPath, "corrupted after snapshot\n", "utf8");
    writeFileSync(path.join(store.notesDir, "stray.md"), "stray", "utf8");

    const verified = JSON.parse(
      runPython(
        python,
        [
          "import json, sys",
          "from pathlib import Path",
          "from mem.store import MemStore",
          "store = MemStore(Path(sys.argv[1]))",
          "cfg = store.read_config()",
          "store.restore_snapshot('ts-run')",
          "print(json.dumps({",
          "  'max_context_lines': cfg.max_context_lines,",
          "  'memory': store.memory_path.read_text(encoding='utf-8'),",
          "  'notes': sorted(p.name for p in store.notes_dir.iterdir()),",
          "}))",
        ].join("\n"),
        [root],
      ),
    ) as Record<string, unknown>;

    assert.deepEqual(verified, {
      max_context_lines: 77,
      memory: "# Memory Index\n- [[ts-page]]\n",
      notes: ["py-note.md", "ts-note.md"],
    });
  });
});
