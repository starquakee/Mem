import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { SessionCapture } from "../../src/capture.js";
import { ContextManager } from "../../src/context.js";
import { listDreamRuns, rollbackDream, runDream } from "../../src/dream.js";
import { ScriptedDreamer } from "../../src/llm/index.js";
import { verifyEventHash, type TranscriptEvent } from "../../src/models.js";
import { NoteStore } from "../../src/notes.js";
import { SearchEngine } from "../../src/search.js";
import { MemStore } from "../../src/store.js";
import { TranscriptStore } from "../../src/transcripts.js";
import { WikiStore } from "../../src/wiki.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const PYTHON_SRC = path.join(REPO_ROOT, "python", "src");

function makeTempDir(t: TestContext): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "mem-compat-e2e-")));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function canRun(command: string, args: string[], env?: Record<string, string>): boolean {
  const probe = spawnSync(command, args, {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env } as Record<string, string>,
    encoding: "utf8",
    timeout: 60_000,
  });
  return probe.status === 0;
}

function runPython(script: string, args: string[]): string {
  const uvProbe = spawnSync("uv", ["--version"], { encoding: "utf8", timeout: 15_000 });
  if (uvProbe.status === 0) {
    const proc = spawnSync("uv", ["run", "--project", "python", "python", "-c", script, ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, PYTHONPATH: PYTHON_SRC },
      encoding: "utf8",
      timeout: 120_000,
    });
    assert.equal(proc.error, undefined);
    assert.equal(proc.status, 0, `uv python failed:\n${proc.stderr}\n${proc.stdout}`);
    return proc.stdout;
  }

  const candidates = [
    process.env.PYTHON,
    path.join(REPO_ROOT, "python", ".venv", "bin", "python3"),
    path.join(REPO_ROOT, ".venv", "bin", "python3"),
    "python3",
    "/opt/homebrew/bin/python3",
  ].filter((candidate): candidate is string => Boolean(candidate));

  const probeCode = "import sys; assert sys.version_info >= (3, 11); import mem.store, mem.dream";
  for (const candidate of candidates) {
    if (candidate.includes(path.sep) && !fs.existsSync(candidate)) {
      continue;
    }
    if (canRun(candidate, ["-c", probeCode], { PYTHONPATH: PYTHON_SRC })) {
      const proc = spawnSync(candidate, ["-c", script, ...args], {
        cwd: REPO_ROOT,
        env: { ...process.env, PYTHONPATH: PYTHON_SRC },
        encoding: "utf8",
        timeout: 120_000,
      });
      assert.equal(proc.error, undefined);
      assert.equal(proc.status, 0, `python failed:\n${proc.stderr}\n${proc.stdout}`);
      return proc.stdout;
    }
  }
  throw new Error("No Python >= 3.11 interpreter with mem package available (tried uv and .venv)");
}

function parseJsonOutput<T>(stdout: string): T {
  const lines = stdout.trim().split("\n").filter((line) => line.trim().length > 0);
  assert.ok(lines.length > 0, "expected JSON output from Python");
  return JSON.parse(lines[lines.length - 1]) as T;
}

function treeBytes(root: string, excludePrefixes: readonly string[] = []): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join("/");
      if (excludePrefixes.some((prefix) => rel === prefix || rel.startsWith(`${prefix}/`))) {
        continue;
      }
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        result[rel] = fs.readFileSync(full).toString("base64");
      }
    }
  };
  walk(root);
  return result;
}

const PY_CREATE_STORE = String.raw`
import json
import sys
from pathlib import Path

from mem.capture import SessionCapture
from mem.context import ContextManager
from mem.dream import run_dream
from mem.llm import ScriptedDreamer
from mem.notes import NoteStore
from mem.store import MemStore
from mem.transcripts import TranscriptStore
from mem.wiki import WikiStore

root = Path(sys.argv[1])
store = MemStore(root)
ts = TranscriptStore(store)
capture = SessionCapture(store)

e1 = ts.append(
    "py-sess-1",
    "assistant",
    "message",
    "The PokeCenter is on the east side.",
    metadata={"step": 1, "ok": True, "标签": "位置"},
)
ts.append(
    "py-sess-1",
    "user",
    "feedback",
    "Correction: east side -> west side",
    metadata={"correction": {"contains": "east side", "replace_with": "west side", "reason": "One-way ledge"}},
)
ts.append(
    "py-sess-2",
    "user",
    "message",
    "数据库迁移必须先于滚动重启 🚀\u2028第二行",
    metadata={"attempt": 2, "tags": ["db", "部署"]},
)

notes = NoteStore(store)
n1 = notes.create(
    "The PokeCenter is on the east side.",
    "py-sess-1",
    source_events=["py-sess-1:evt_000001"],
    tags=["pokemon", "mt-moon"],
    status="unverified",
    note_id="note-20261203-aaaa01",
)
n2 = notes.create(
    'Run "db:migrate" before rolling restart\n第二行：先迁移再重启',
    "py-sess-2",
    source_events=["py-sess-2:evt_000001"],
    tags=["database", "deploy"],
    status="verified",
    note_id="note-20261203-bbbb02",
)
n3 = notes.create(
    "API rate limit is 100 req/min per token",
    "py-sess-2",
    tags=["api"],
    status="unverified",
    note_id="note-20261203-cccc03",
)
capture.record_feedback("py-sess-2", "Confirmed 100 req/min limit under load", True, note_ids=[n3.id])

wiki = WikiStore(store)
wiki.upsert(
    "db-migrations",
    "Database Migrations",
    "Run ` + "`db:migrate`" + String.raw` before rolling restarts. See [[deploy-checklist]].",
    source_notes=[n2.id],
    source_events=["py-sess-2:evt_000001"],
)
wiki.upsert(
    "deploy-checklist",
    "Deploy Checklist",
    "1. Migrate DB\n2. Rolling restart\n3. Verify health",
    source_notes=[n2.id],
)
ContextManager(store).write("# Memory Index\n\n- [[db-migrations]] — Migrate first\n- [[deploy-checklist]] — Deploy steps\n")

py_run = run_dream(store, ScriptedDreamer())
loaded = ContextManager(store).load(strict=True)
events = [e.to_dict() for s in ts.list_sessions() for e in ts.read_session(s)]
print(json.dumps({
    "sessions": ts.list_sessions(),
    "chains": {s: ts.verify_chain(s) for s in ts.list_sessions()},
    "events": events,
    "note_ids": [n.id for n in notes.list()],
    "wiki_slugs": [p.slug for p in wiki.list()],
    "broken_links": ContextManager(store).broken_links(),
    "dangling_links": wiki.dangling_links(),
    "dream_run_id": py_run.run_id,
    "dream_status": py_run.status,
    "dream_corrected": py_run.counts["notes_corrected"],
    "memory_md": loaded,
}, ensure_ascii=False, sort_keys=True))
`;

const PY_VERIFY_TS_STORE = String.raw`
import json
import sys
from pathlib import Path

from mem.context import ContextManager
from mem.dream import list_dream_runs, rollback_dream, run_dream
from mem.llm import ScriptedDreamer
from mem.notes import NoteStore
from mem.search import SearchEngine
from mem.store import MemStore
from mem.transcripts import TranscriptStore
from mem.wiki import WikiStore

root = Path(sys.argv[1])
ts_run_id = sys.argv[2]
store = MemStore(root)
ts = TranscriptStore(store)
notes = NoteStore(store)
wiki = WikiStore(store)
ctx = ContextManager(store)

events = [e for s in ts.list_sessions() for e in ts.read_session(s)]
chains = {s: ts.verify_chain(s) for s in ts.list_sessions()}
hashes_ok = all(e.verify_hash() for e in events)
hits = SearchEngine(store).query("数据库迁移", limit=5)
runs_before = list_dream_runs(store)
mem_before = ctx.load(strict=True)
broken = ctx.broken_links()
dangling = wiki.dangling_links()
note_list = [n.to_dict() for n in notes.list()]
wiki_slugs = [p.slug for p in wiki.list()]
pokemon_page = wiki.get("pokemon").body
ts_report = json.loads((store.runs_dir / (ts_run_id + ".json")).read_text(encoding="utf-8"))

py_run = run_dream(store, ScriptedDreamer())
mem_after_py_dream = ctx.load(strict=True)
rolled = rollback_dream(store, py_run.run_id)
mem_after_rollback = ctx.load(strict=True)

print(json.dumps({
    "sessions": ts.list_sessions(),
    "chains": chains,
    "hashes_ok": hashes_ok,
    "events": [e.to_dict() for e in events],
    "notes": note_list,
    "wiki_slugs": wiki_slugs,
    "pokemon_page": pokemon_page,
    "search_hits": [h.to_dict() for h in hits],
    "prior_runs": [{"run_id": r.run_id, "status": r.status, "counts": r.counts} for r in runs_before],
    "ts_report_status": ts_report["status"],
    "broken_links": broken,
    "dangling_links": dangling,
    "mem_before": mem_before,
    "py_run_status": py_run.status,
    "py_run_id": py_run.run_id,
    "rolled_status": rolled.status,
    "rollback_restored": mem_after_rollback == mem_after_py_dream,
}, ensure_ascii=False, sort_keys=True))
`;

describe("Python <-> TypeScript .mem/ v1 bidirectional compatibility", () => {
  it("reads, hash-verifies, searches, and dreams a Python-generated store (transcripts, notes, wiki, dream)", async (t) => {
    const pyRoot = makeTempDir(t);
    const py = parseJsonOutput<{
      sessions: string[];
      chains: Record<string, boolean>;
      events: TranscriptEvent[];
      note_ids: string[];
      wiki_slugs: string[];
      broken_links: string[];
      dangling_links: unknown[];
      dream_run_id: string;
      dream_status: string;
      dream_corrected: number;
      memory_md: string;
    }>(runPython(PY_CREATE_STORE, [pyRoot]));

    assert.deepEqual(py.sessions, ["py-sess-1", "py-sess-2"]);
    assert.deepEqual(py.chains, { "py-sess-1": true, "py-sess-2": true });
    assert.equal(py.dream_status, "completed");
    assert.equal(py.dream_corrected, 1);
    assert.deepEqual(py.broken_links, []);
    assert.deepEqual(py.dangling_links, []);

    const store = new MemStore(pyRoot);
    const transcripts = new TranscriptStore(store);
    assert.deepEqual(transcripts.listSessions(), py.sessions);
    for (const sessionId of py.sessions) {
      assert.equal(transcripts.verifyChain(sessionId), true);
    }
    const tsEvents = py.sessions.flatMap((sessionId) => transcripts.readSession(sessionId));
    assert.equal(tsEvents.length, py.events.length);
    for (let i = 0; i < tsEvents.length; i += 1) {
      assert.equal(verifyEventHash(tsEvents[i]), true, `hash mismatch on ${tsEvents[i].id}`);
      assert.deepEqual(tsEvents[i], py.events[i]);
    }
    assert.equal(tsEvents[2].content, "数据库迁移必须先于滚动重启 🚀\u2028第二行");
    assert.deepEqual(tsEvents[0].metadata, { step: 1, ok: true, "标签": "位置" });

    const notes = new NoteStore(store);
    const noteMap = new Map(notes.list().map((note) => [note.id, note]));
    assert.deepEqual([...noteMap.keys()].sort(), py.note_ids);
    const n1 = noteMap.get("note-20261203-aaaa01");
    const n2 = noteMap.get("note-20261203-bbbb02");
    const n3 = noteMap.get("note-20261203-cccc03");
    assert.ok(n1 && n2 && n3);
    assert.equal(n1.body, "The PokeCenter is on the west side.");
    assert.equal(n1.status, "stale");
    assert.deepEqual(n1.tags, ["pokemon", "mt-moon"]);
    assert.equal(n2.body, 'Run "db:migrate" before rolling restart\n第二行：先迁移再重启');
    assert.deepEqual(n2.source_events, ["py-sess-2:evt_000001"]);
    assert.equal(n3.status, "stale");
    assert.ok(n3.source_events.includes("py-sess-2:evt_000002"));

    const wiki = new WikiStore(store);
    assert.deepEqual(wiki.list().map((page) => page.slug), py.wiki_slugs);
    assert.ok(py.wiki_slugs.includes("pokemon"));
    assert.ok(py.wiki_slugs.includes("database"));
    assert.ok(py.wiki_slugs.includes("db-migrations"));
    assert.ok(py.wiki_slugs.includes("deploy-checklist"));
    const pokemon = wiki.get("pokemon");
    assert.match(pokemon.body, /west side/);
    assert.ok(!pokemon.body.includes("east side"));
    assert.deepEqual(wiki.danglingLinks(), []);

    const context = new ContextManager(store);
    assert.equal(context.load(true), py.memory_md);
    assert.equal(context.measure(py.memory_md).within_budget, true);
    assert.deepEqual(context.brokenLinks(), []);

    const search = new SearchEngine(store);
    const zhHits = search.query("数据库迁移");
    assert.ok(zhHits.length > 0);
    assert.ok(zhHits.every((hit) => hit.doc_id !== "note:note-20261203-bbbb02"));
    const pokemonHits = search.query("PokeCenter west");
    assert.ok(pokemonHits.some((hit) => hit.doc_id === "wiki:pokemon"));
    assert.ok(pokemonHits.every((hit) => hit.doc_id !== "note:note-20261203-aaaa01"));
    const pokemonHitsWithStale = search.query("PokeCenter west", { includeStale: true });
    assert.ok(pokemonHitsWithStale.some((hit) => hit.doc_id === "note:note-20261203-aaaa01"));
    const txHits = search.query("PokeCenter", { includeTranscripts: true });
    assert.ok(txHits.some((hit) => hit.doc_id === "transcript:py-sess-1:evt_000001"));

    const pyRuns = listDreamRuns(store);
    assert.equal(pyRuns.length, 1);
    assert.equal(pyRuns[0].run_id, py.dream_run_id);
    assert.equal(pyRuns[0].status, "completed");
    assert.ok(fs.existsSync(path.join(store.memDir, "snapshots", py.dream_run_id, "MEMORY.md")));

    const beforeTsDream = treeBytes(store.memDir);
    const tsRun = await runDream(store, new ScriptedDreamer());
    assert.equal(tsRun.status, "completed");
    assert.equal(listDreamRuns(store).length, 2);
    assert.deepEqual(listDreamRuns(store)[0].run_id, py.dream_run_id);

    const rolledBack = await rollbackDream(store, tsRun.run_id);
    assert.equal(rolledBack.status, "rolled_back");
    assert.ok(fs.existsSync(path.join(store.memDir, "snapshots", tsRun.run_id, "MEMORY.md")));
    const afterRollback = treeBytes(store.memDir, [`runs/${tsRun.run_id}.json`, `snapshots/${tsRun.run_id}`]);
    assert.deepEqual(afterRollback, beforeTsDream);
    assert.equal(context.load(true), py.memory_md);
    assert.equal(transcripts.verifyChain("py-sess-1"), true);
    assert.equal(transcripts.verifyChain("py-sess-2"), true);
  });

  it("writes a TS store (transcripts, notes, wiki, dream) that Python reads, verifies, searches, and dreams", async (t) => {
    const tsRoot = makeTempDir(t);
    const store = new MemStore(tsRoot);
    const capture = new SessionCapture(store);

    capture.recordEvent("ts-sess-1", "assistant", "message", "The PokeCenter is on the east side.", {
      step: 1,
      ok: true,
      "标签": "位置",
    });
    capture.recordEvent(
      "ts-sess-1",
      "user",
      "feedback",
      "Correction: east side -> west side",
      { correction: { contains: "east side", replace_with: "west side", reason: "One-way ledge" } },
    );
    capture.recordEvent("ts-sess-2", "user", "message", "数据库迁移必须先于滚动重启 🚀\u2028第二行", {
      attempt: 2,
      tags: ["db", "部署"],
    });

    const notes = new NoteStore(store);
    notes.create({
      body: "The PokeCenter is on the east side.",
      sessionId: "ts-sess-1",
      sourceEvents: ["ts-sess-1:evt_000001"],
      tags: ["pokemon", "mt-moon"],
      status: "unverified",
      noteId: "note-20261203-aaaa01",
    });
    const n2 = notes.create({
      body: 'Run "db:migrate" before rolling restart\n第二行：先迁移再重启',
      sessionId: "ts-sess-2",
      sourceEvents: ["ts-sess-2:evt_000001"],
      tags: ["database", "deploy"],
      status: "verified",
      noteId: "note-20261203-bbbb02",
    });
    const n3 = notes.create({
      body: "API rate limit is 100 req/min per token",
      sessionId: "ts-sess-2",
      tags: ["api"],
      status: "unverified",
      noteId: "note-20261203-cccc03",
    });
    capture.recordFeedback({
      sessionId: "ts-sess-2",
      content: "Confirmed 100 req/min limit under load",
      correct: true,
      noteIds: [n3.id],
    });

    const wiki = new WikiStore(store);
    wiki.upsert({
      slug: "db-migrations",
      title: "Database Migrations",
      body: "Run `db:migrate` before rolling restarts. See [[deploy-checklist]].",
      sourceNotes: [n2.id],
      sourceEvents: ["ts-sess-2:evt_000001"],
    });
    wiki.upsert({
      slug: "deploy-checklist",
      title: "Deploy Checklist",
      body: "1. Migrate DB\n2. Rolling restart\n3. Verify health",
      sourceNotes: [n2.id],
    });
    const context = new ContextManager(store);
    context.write("# Memory Index\n\n- [[db-migrations]] — Migrate first\n- [[deploy-checklist]] — Deploy steps\n");

    const tsRun = await runDream(store, new ScriptedDreamer());
    assert.equal(tsRun.status, "completed");
    assert.equal(tsRun.counts.notes_corrected, 1);
    const tsMemory = context.load(true);

    const py = parseJsonOutput<{
      sessions: string[];
      chains: Record<string, boolean>;
      hashes_ok: boolean;
      events: TranscriptEvent[];
      notes: Array<{ id: string; body: string; status: string; source_events: string[] }>;
      wiki_slugs: string[];
      pokemon_page: string;
      search_hits: Array<{ doc_id: string; layer: string }>;
      prior_runs: Array<{ run_id: string; status: string; counts: Record<string, number> }>;
      ts_report_status: string;
      broken_links: string[];
      dangling_links: unknown[];
      mem_before: string;
      py_run_status: string;
      py_run_id: string;
      rolled_status: string;
      rollback_restored: boolean;
    }>(runPython(PY_VERIFY_TS_STORE, [tsRoot, tsRun.run_id]));

    assert.deepEqual(py.sessions, ["ts-sess-1", "ts-sess-2"]);
    assert.deepEqual(py.chains, { "ts-sess-1": true, "ts-sess-2": true });
    assert.equal(py.hashes_ok, true);
    const tsEvents = py.sessions.flatMap((sessionId) => new TranscriptStore(store).readSession(sessionId));
    assert.deepEqual(py.events, tsEvents);
    assert.equal(py.notes.length, 3);
    assert.equal(py.notes.find((note) => note.id === "note-20261203-aaaa01")?.body, "The PokeCenter is on the west side.");
    assert.ok(py.notes.find((note) => note.id === "note-20261203-cccc03")?.source_events.includes("ts-sess-2:evt_000002"));
    assert.ok(py.wiki_slugs.includes("pokemon"));
    assert.ok(py.wiki_slugs.includes("database"));
    assert.match(py.pokemon_page, /west side/);
    assert.ok(py.search_hits.length > 0);
    const tsEngine = new SearchEngine(store);
    const tsZhWithStale = tsEngine.query("数据库迁移", { limit: 5, includeStale: true });
    assert.deepEqual(
      tsZhWithStale.map((hit) => ({ doc_id: hit.doc_id, layer: hit.layer })),
      py.search_hits.map((hit) => ({ doc_id: hit.doc_id, layer: hit.layer })),
    );
    const tsZhDefault = tsEngine.query("数据库迁移", { limit: 5 });
    assert.ok(tsZhDefault.length > 0);
    assert.ok(tsZhDefault.every((hit) => hit.doc_id !== "note:note-20261203-bbbb02"));
    assert.equal(py.prior_runs.length, 1);
    assert.equal(py.prior_runs[0].run_id, tsRun.run_id);
    assert.equal(py.prior_runs[0].status, "completed");
    assert.equal(py.ts_report_status, "completed");
    assert.deepEqual(py.broken_links, []);
    assert.deepEqual(py.dangling_links, []);
    assert.equal(py.mem_before, tsMemory);
    assert.equal(py.py_run_status, "completed");
    assert.equal(py.rolled_status, "rolled_back");
    assert.equal(py.rollback_restored, true);
    assert.notEqual(py.py_run_id, tsRun.run_id);

    const tsRunsAfter = listDreamRuns(store);
    assert.equal(tsRunsAfter.length, 2);
    assert.equal(tsRunsAfter[1].run_id, py.py_run_id);
    assert.equal(tsRunsAfter[1].status, "rolled_back");
    assert.equal(context.load(true), py.mem_before);
    assert.equal(new TranscriptStore(store).verifyChain("ts-sess-1"), true);
    assert.equal(new TranscriptStore(store).verifyChain("ts-sess-2"), true);
  });
});
