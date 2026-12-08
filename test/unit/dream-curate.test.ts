import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { SessionCapture } from "../../src/capture.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { BudgetExceededError, ContextManager, extractLinks } from "../../src/context.js";
import { auditNotes } from "../../src/dream-audit.js";
import { consolidateWiki } from "../../src/dream-consolidate.js";
import {
  CURATE_INSTRUCTIONS,
  CurateResult,
  curateContext,
  deterministicCurate,
  scoreCandidate,
  type CuratePayload,
} from "../../src/dream-curate.js";
import { DreamerError, ScriptedDreamer, type StageHandler } from "../../src/llm/index.js";
import { NoteStore } from "../../src/notes.js";
import { MemStore } from "../../src/store.js";
import { TranscriptStore } from "../../src/transcripts.js";
import { WikiStore } from "../../src/wiki.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

function makeTempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "mem-dream-curate-test-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeStores(root: string): {
  store: MemStore;
  transcripts: TranscriptStore;
  notes: NoteStore;
  wiki: WikiStore;
} {
  const store = new MemStore(root);
  return {
    store,
    transcripts: new TranscriptStore(store),
    notes: new NoteStore(store),
    wiki: new WikiStore(store),
  };
}

function listMarkdownFiles(dir: string): string[] {
  if (!existsSync(dir)) {
    return [];
  }
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      for (const child of listMarkdownFiles(full)) {
        out.push(path.join(entry.name, child));
      }
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      out.push(entry.name);
    }
  }
  return out.sort();
}

function snapshotTree(store: MemStore): Record<string, string> {
  const snapshot: Record<string, string> = {};
  snapshot["MEMORY.md"] = readFileSync(store.memoryPath, "utf8");
  for (const subdir of ["notes", "wiki"]) {
    const base = path.join(store.memDir, subdir);
    for (const rel of listMarkdownFiles(base)) {
      snapshot[`${subdir}/${rel}`] = readFileSync(path.join(base, rel), "utf8");
    }
  }
  return snapshot;
}

function scriptedCurate(handler: StageHandler): ScriptedDreamer {
  return new ScriptedDreamer({ handlers: { curate: handler } });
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
      ["-c", "import sys; assert sys.version_info >= (3, 11); import mem.dream_curate"],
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
  throw new Error("No Python >= 3.11 interpreter could import mem.dream_curate");
}

function runPythonJson<T>(python: string, script: string, input: unknown): T {
  const proc = spawnSync(python, ["-c", script], {
    cwd: REPO_ROOT,
    env: { ...process.env, PYTHONPATH: path.join(REPO_ROOT, "python", "src") },
    input: JSON.stringify(input),
    encoding: "utf8",
  });
  assert.equal(proc.status, 0, `Python script failed:\n${proc.stderr}`);
  return JSON.parse(proc.stdout) as T;
}

describe("scoreCandidate", () => {
  it("weights verification, usage, citations, and recency", () => {
    const base = {
      kind: "note",
      status: "unverified",
      use_count: 0,
      source_events: [],
      updated_at: "2026-12-03T12:00:00Z",
    };
    const referenceTime = Date.parse("2026-12-03T12:00:00Z");
    const plain = scoreCandidate(base, { referenceTime });
    const verified = scoreCandidate({ ...base, status: "verified" }, { referenceTime });
    const used = scoreCandidate({ ...base, use_count: 2 }, { referenceTime });
    const cited = scoreCandidate({ ...base, source_events: ["s:e1", "s:e2"] }, { referenceTime });
    const older = scoreCandidate({ ...base, updated_at: "2026-11-03T12:00:00Z" }, { referenceTime });

    assert.ok(verified > plain + 90);
    assert.ok(used > plain + 15);
    assert.ok(cited > plain + 3);
    assert.ok(plain > older);
  });

  it("treats naive timestamps as UTC and ignores invalid timestamps", () => {
    const referenceTime = Date.parse("2026-12-03T12:00:00Z");
    const naive = scoreCandidate(
      { kind: "note", status: "unverified", updated_at: "2026-12-03T12:00:00" },
      { referenceTime },
    );
    const zulu = scoreCandidate(
      { kind: "note", status: "unverified", updated_at: "2026-12-03T12:00:00Z" },
      { referenceTime },
    );
    const offset = scoreCandidate(
      { kind: "note", status: "unverified", updated_at: "2026-12-03T20:00:00+08:00" },
      { referenceTime },
    );
    const invalid = scoreCandidate(
      { kind: "note", status: "unverified", updated_at: "2026-02-30T12:00:00Z" },
      { referenceTime },
    );
    assert.equal(naive, zulu);
    assert.equal(offset, zulu);
    assert.equal(invalid, 0);
  });

  it("preserves microsecond precision when scoring sub-millisecond timestamps", () => {
    const referenceTime = Date.parse("2026-12-03T12:00:00.001Z");
    const earlier = scoreCandidate(
      { kind: "note", status: "unverified", updated_at: "2026-12-03T12:00:00.000100Z" },
      { referenceTime },
    );
    const later = scoreCandidate(
      { kind: "note", status: "unverified", updated_at: "2026-12-03T12:00:00.000900Z" },
      { referenceTime },
    );
    assert.ok(later > earlier);
  });

  it("scores wiki pages using all citing notes regardless of stale status", () => {
    const notesById = {
      staleHigh: { id: "staleHigh", status: "stale", use_count: 12 },
      verifiedLow: { id: "verifiedLow", status: "verified", use_count: 0 },
    };
    const staleBacked = scoreCandidate(
      { kind: "wiki", source_notes: ["staleHigh"], source_events: [] },
      { notesById },
    );
    const verifiedBacked = scoreCandidate(
      { kind: "wiki", source_notes: ["verifiedLow"], source_events: [] },
      { notesById },
    );
    assert.equal(staleBacked, 20 + 10 * 12 + 2);
    assert.equal(verifiedBacked, 20 + 100 + 2);
    assert.ok(staleBacked > verifiedBacked);
  });
});

describe("CurateResult", () => {
  it("validates invariants and returns a detached toDict()", (t) => {
    const usage = new ContextManager(new MemStore(makeTempDir(t))).measure("# Memory Index\n");
    const result = new CurateResult({
      candidates: 1,
      promoted: ["note-1"],
      demoted: [],
      wiki_upserted: [],
      memory_md: "# Memory Index\n",
      usage,
    });
    const dict = result.toDict();
    assert.equal(dict.candidates, 1);
    assert.deepEqual(dict.usage, usage);
    dict.promoted.push("mutated");
    assert.deepEqual(result.promoted, ["note-1"]);
    assert.throws(() => new CurateResult({ candidates: -1 }), /non-negative int/);
  });
});

describe("curateContext payload", () => {
  it("scores active notes and wiki pages, includes all notes, and sends budget", async (t) => {
    const { store, transcripts, notes, wiki } = makeStores(makeTempDir(t));
    const evt1 = transcripts.append("sess-1", "user", "message", "Rule one");
    const evt2 = transcripts.append("sess-1", "user", "feedback", "Confirmed");
    const low = notes.create({ body: "Unverified guess", sessionId: "sess-1" });
    const high = notes.create({
      body: "Verified database rule",
      sessionId: "sess-1",
      sourceEvents: [`sess-1:${evt1.id}`, `sess-1:${evt2.id}`],
      tags: ["db"],
      status: "verified",
    });
    for (let i = 0; i < 3; i += 1) {
      notes.update(high.id, { incrementUse: true });
    }
    const stale = notes.create({ body: "Obsolete stale note", sessionId: "sess-1", status: "stale" });
    wiki.upsert({ slug: "db", title: "Database", body: "# Database\n\nVerified database rule summary." });

    let captured: CuratePayload | undefined;
    const result = await curateContext(
      store,
      scriptedCurate((payload) => {
        captured = payload as CuratePayload;
        return {
          memory_md: payload.current_memory_md,
          promoted: [],
          demoted: [],
        };
      }),
    );

    assert.ok(captured);
    assert.equal(result.candidates, 3);
    assert.equal(result.usage?.within_budget, true);
    assert.deepEqual(captured.budget, { max_context_lines: 200, max_context_bytes: 25600 });
    assert.equal(captured.current_memory_md, "# Memory Index\n");
    assert.equal(captured.instructions, CURATE_INSTRUCTIONS);
    const ids = captured.candidates.map((item) => item.id);
    assert.ok(ids.includes(low.id));
    assert.ok(ids.includes(high.id));
    assert.ok(ids.includes("wiki:db"));
    assert.ok(captured.candidates.every((item) => item.status !== "stale"));
    assert.deepEqual(captured.all_notes.map((item) => item.id).sort(), [low.id, high.id, stale.id].sort());
    const scores = captured.candidates.map((item) => item.score ?? 0);
    assert.deepEqual(scores, [...scores].sort((a, b) => b - a));
    const byId = new Map(captured.candidates.map((item) => [item.id, item]));
    assert.equal(byId.get(high.id)?.use_count, 3);
    assert.equal(byId.get(high.id)?.citation_count, 2);
    assert.ok((byId.get(high.id)?.score ?? 0) > (byId.get(low.id)?.score ?? 0));
    assert.ok((byId.get("wiki:db")?.score ?? 0) > (byId.get(low.id)?.score ?? 0));
  });

  it("omits all_notes and caps candidates and wiki_pages for external dreamers while ScriptedDreamer keeps full payloads", async (t) => {
    const { store, notes, wiki } = makeStores(makeTempDir(t));
    const verified = Array.from({ length: 20 }, (_, i) =>
      notes.create({
        body: `Verified rule ${i}`,
        sessionId: "sess-1",
        tags: ["rules"],
        status: "verified",
      }),
    );
    for (const note of verified) {
      notes.update(note.id, { incrementUse: true });
      notes.update(note.id, { incrementUse: true });
    }
    for (let i = 0; i < 100; i += 1) {
      notes.create({ body: `Unverified note ${i}`, sessionId: "sess-1" });
    }
    for (let i = 0; i < 30; i += 1) {
      notes.create({ body: `Stale note ${i}`, sessionId: "sess-1", status: "stale" });
    }
    for (let i = 0; i < 110; i += 1) {
      const slug = `topic-${String(i).padStart(3, "0")}`;
      wiki.upsert({
        slug,
        title: `Topic ${i}`,
        body: `# Topic ${i}\n\n${"🚀".repeat(600)} summary ${i}.`,
        sourceNotes: i % 2 === 0 ? [verified[(i / 2) % verified.length].id] : [],
      });
    }

    let externalPayload: Record<string, unknown> | undefined;
    const externalResult = await curateContext(store, {
      async completeJson(stage, payload) {
        assert.equal(stage, "curate");
        externalPayload = payload;
        return { memory_md: payload.current_memory_md, promoted: [], demoted: [] };
      },
    });

    assert.ok(externalPayload);
    assert.equal(externalResult.candidates, 230);
    assert.equal(Object.hasOwn(externalPayload, "all_notes"), false);
    assert.equal(externalPayload.all_notes, undefined);

    const externalCandidates = externalPayload.candidates as CuratePayload["candidates"];
    const externalWikiPages = externalPayload.wiki_pages as CuratePayload["wiki_pages"];
    assert.equal(externalCandidates.length, 100);
    assert.equal(externalWikiPages.length, 100);

    const externalScores = externalCandidates.map((item) => item.score ?? 0);
    assert.deepEqual(externalScores, [...externalScores].sort((a, b) => b - a));
    for (const candidate of externalCandidates) {
      if (candidate.kind === "wiki") {
        assert.ok(Array.from(candidate.body).length <= 500);
      }
    }
    for (const page of externalWikiPages) {
      assert.ok(typeof page.body === "string");
      assert.ok(Array.from(page.body).length <= 500);
    }

    let scriptedPayload: CuratePayload | undefined;
    await curateContext(
      store,
      scriptedCurate((payload) => {
        scriptedPayload = payload as unknown as CuratePayload;
        return { memory_md: payload.current_memory_md, promoted: [], demoted: [] };
      }),
    );

    assert.ok(scriptedPayload);
    assert.equal(scriptedPayload.all_notes.length, 150);
    assert.equal(scriptedPayload.candidates.length, 230);
    assert.equal(scriptedPayload.wiki_pages.length, 110);
    assert.ok(scriptedPayload.wiki_pages.every((page) => Array.from(page.body as string).length > 600));

    const expectedTopCandidateIds = scriptedPayload.candidates.slice(0, 100).map((item) => item.id);
    assert.deepEqual(
      externalCandidates.map((item) => item.id),
      expectedTopCandidateIds,
    );

    const expectedTopWikiSlugs = scriptedPayload.candidates
      .filter((item) => item.kind === "wiki")
      .slice(0, 100)
      .map((item) => item.slug);
    assert.deepEqual(
      externalWikiPages.map((page) => page.slug),
      expectedTopWikiSlugs,
    );
    const topIndex = Number(String(expectedTopWikiSlugs[0]).slice(-3));
    const topFullBody = `# Topic ${topIndex}\n\n${"🚀".repeat(600)} summary ${topIndex}.`;
    assert.equal(externalWikiPages[0].body, Array.from(topFullBody).slice(0, 500).join(""));
  });

  it("passes rebuildIndex: false to wiki upserts and rebuilds the index once before writing MEMORY.md", async (t) => {
    const { store, notes, wiki } = makeStores(makeTempDir(t));
    notes.create({ body: "Detail A", sessionId: "sess-1", tags: ["topic-a"] });
    notes.create({ body: "Detail B", sessionId: "sess-1", tags: ["topic-b"] });

    const order: string[] = [];
    const originalUpsert = WikiStore.prototype.upsert;
    const originalRebuild = WikiStore.prototype.rebuildIndex;
    const originalWrite = ContextManager.prototype.write;
    const upsertSpy = t.mock.method(WikiStore.prototype, "upsert", function (
      this: WikiStore,
      ...args: Parameters<WikiStore["upsert"]>
    ) {
      order.push("upsert");
      return originalUpsert.apply(this, args);
    });
    const rebuildSpy = t.mock.method(WikiStore.prototype, "rebuildIndex", function (
      this: WikiStore,
      ...args: Parameters<WikiStore["rebuildIndex"]>
    ) {
      order.push("rebuildIndex");
      return originalRebuild.apply(this, args);
    });
    t.mock.method(ContextManager.prototype, "write", function (
      this: ContextManager,
      ...args: Parameters<ContextManager["write"]>
    ) {
      order.push("writeMemory");
      return originalWrite.apply(this, args);
    });

    const result = await curateContext(store, new ScriptedDreamer());

    assert.deepEqual(result.wiki_upserted, ["topic-a", "topic-b"]);
    assert.equal(upsertSpy.mock.callCount(), 2);
    for (const call of upsertSpy.mock.calls) {
      assert.equal(call.arguments[0].rebuildIndex, false);
    }
    assert.equal(rebuildSpy.mock.callCount(), 1);
    assert.deepEqual(order, ["upsert", "upsert", "rebuildIndex", "writeMemory"]);
    const index = readFileSync(path.join(store.wikiDir, "index.md"), "utf8");
    assert.ok(index.includes("[[topic-a|Topic A]]"));
    assert.ok(index.includes("[[topic-b|Topic B]]"));
    assert.equal(wiki.danglingLinks().length, 0);
  });

  it("does not rebuild wiki/index.md when no wiki pages are upserted", async (t) => {
    const { store, notes } = makeStores(makeTempDir(t));
    notes.create({ body: "Verified rule", sessionId: "sess-1", status: "verified" });
    const rebuildSpy = t.mock.method(WikiStore.prototype, "rebuildIndex");

    const result = await curateContext(store, new ScriptedDreamer());

    assert.deepEqual(result.wiki_upserted, []);
    assert.equal(rebuildSpy.mock.callCount(), 0);
  });
});

describe("deterministic curateContext", () => {
  it("promotes verified rules and demotes unverified notes into wiki pages", async (t) => {
    const { store, transcripts, notes, wiki } = makeStores(makeTempDir(t));
    const evt = transcripts.append("sess-1", "user", "feedback", "Confirmed");
    const verified = Array.from({ length: 4 }, (_, i) =>
      notes.create({
        body: `Verified rule ${i}: always check index before query`,
        sessionId: "sess-1",
        sourceEvents: [`sess-1:${evt.id}`],
        tags: ["db"],
        status: "verified",
      }),
    );
    const unverified = Array.from({ length: 6 }, (_, i) =>
      notes.create({
        body: `Unverified detail ${i} about database internals`,
        sessionId: "sess-1",
        tags: [i % 2 === 0 ? "db" : "noise"],
      }),
    );

    const result = await curateContext(store, new ScriptedDreamer());

    const memory = new ContextManager(store).load();
    assert.equal(memory, result.memory_md);
    assert.ok(memory.startsWith("# Memory Index\n\n## Rules\n"));
    assert.ok(memory.includes("## Wiki\n"));
    for (const note of verified) {
      assert.ok(memory.includes(`- ${note.body} (${note.id}, sess-1:${evt.id})`));
    }
    assert.ok(memory.includes("- [[db]] — "));
    assert.ok(memory.includes("- [[noise]] — "));
    for (const note of unverified) {
      assert.ok(!memory.includes(`- ${note.body} (`));
      assert.equal(notes.get(note.id).status, "stale");
    }

    const dbPage = wiki.get("db");
    assert.deepEqual(
      new Set(dbPage.source_notes),
      new Set(unverified.filter((note) => note.tags[0] === "db").map((note) => note.id)),
    );
    for (const note of unverified) {
      const page = note.tags[0] === "db" ? wiki.get("db") : wiki.get("noise");
      assert.ok(page.body.includes(note.body));
    }
    assert.deepEqual(new Set(result.demoted), new Set(unverified.map((note) => note.id)));
    assert.equal(result.demoted.length, unverified.length);
    assert.deepEqual(new ContextManager(store).brokenLinks(), []);
    assert.deepEqual(wiki.danglingLinks(), []);
  });

  it("keeps 360 notes within the default 200-line / 25,600-byte budget without losing details", async (t) => {
    const { store, transcripts, notes, wiki } = makeStores(makeTempDir(t));
    const verifiedNotes = [];
    for (let i = 0; i < 60; i += 1) {
      const body =
        `Verified rule ${String(i).padStart(2, "0")}: check query plan before execution\n` +
        `Evidence line ${i}: keep joins indexed and bounded.`;
      verifiedNotes.push(
        notes.create({
          body,
          sessionId: "sess-1",
          sourceEvents: [`sess-1:evt_${String((i % 5) + 1).padStart(6, "0")}`],
          tags: ["rules"],
          status: "verified",
        }),
      );
    }
    for (let i = 0; i < 5; i += 1) {
      transcripts.append("sess-1", "assistant", "message", `Evidence ${i}`);
    }

    const allBodies: string[] = [];
    for (let i = 0; i < 300; i += 1) {
      const tag = `topic-${i % 25}`;
      const verbose = (
        `Verbose observation ${i} with extra context ` +
        (i % 3 === 0 ? "数据库索引与查询优化细节。" : "additional noisy detail ".repeat(12))
      ).trim();
      allBodies.push(verbose);
      notes.create({ body: verbose, sessionId: "sess-2", tags: [tag] });
    }

    const result = await curateContext(store, new ScriptedDreamer());

    assert.equal(result.candidates, 360);
    const usage = new ContextManager(store).measure(result.memory_md);
    assert.equal(usage.within_budget, true);
    assert.ok(usage.lines <= 200);
    assert.ok(usage.bytes <= 25600);
    assert.deepEqual(result.usage, usage);
    const loaded = new ContextManager(store).load();
    assert.equal(loaded, result.memory_md);
    assert.ok(loaded.includes("- [[topic-0]] — "));
    assert.ok(loaded.includes("Verified rule 00"));

    const wikiText = wiki
      .list()
      .map((page) => page.body)
      .join("\n");
    for (const body of allBodies) {
      assert.ok(wikiText.includes(body));
    }
    for (const note of verifiedNotes.slice(0, 5)) {
      const collapsed = note.body.split(/\s+/).join(" ");
      assert.ok(loaded.includes(collapsed));
    }
    assert.deepEqual(new ContextManager(store).brokenLinks(), []);
    assert.deepEqual(wiki.danglingLinks(), []);
  });

  it("demotes 320 long verified notes under a tight budget using wiki pointers", async (t) => {
    const { store, notes, wiki } = makeStores(makeTempDir(t));
    store.writeConfig({ ...DEFAULT_CONFIG, max_context_lines: 50, max_context_bytes: 4000 });
    const bodies = Array.from(
      { length: 320 },
      (_, i) => `Long verified rule ${String(i).padStart(3, "0")}: ${"x".repeat(260)} tail-${i}`,
    );
    for (let i = 0; i < bodies.length; i += 1) {
      notes.create({
        body: bodies[i],
        sessionId: "sess-1",
        tags: [`group-${i % 8}`],
        status: "verified",
      });
    }

    const result = await curateContext(store, new ScriptedDreamer());

    const usage = new ContextManager(store).measure(result.memory_md);
    assert.ok(usage.lines <= 50);
    assert.ok(usage.bytes <= 4000);
    assert.equal(usage.within_budget, true);
    assert.ok(result.demoted.length > 0);
    assert.ok(result.memory_md.includes("([[group-0]])"));
    const wikiText = wiki
      .list()
      .map((page) => page.body)
      .join("\n");
    for (const body of bodies) {
      assert.ok(wikiText.includes(body));
    }
    assert.deepEqual(new ContextManager(store).brokenLinks(), []);
  });

  for (const [maxLines, maxBytes] of [
    [2, 20],
    [1, 10],
    [1, 15],
    [3, 40],
  ] as const) {
    it(`never exceeds tiny custom budget (${maxLines} lines / ${maxBytes} bytes)`, async (t) => {
      const { store, notes } = makeStores(makeTempDir(t));
      store.writeConfig({ ...DEFAULT_CONFIG, max_context_lines: maxLines, max_context_bytes: maxBytes });
      for (let i = 0; i < 20; i += 1) {
        notes.create({ body: `Rule ${i}`, sessionId: "sess-1", status: "verified" });
      }

      const result = await curateContext(store, new ScriptedDreamer());
      const usage = new ContextManager(store).measure(result.memory_md);
      assert.equal(usage.within_budget, true);
      assert.ok(usage.lines <= maxLines);
      assert.ok(usage.bytes <= maxBytes);
      if (maxBytes < Buffer.byteLength("# Memory Index\n", "utf8")) {
        assert.equal(result.memory_md, "");
      }
    });
  }

  it("ranks high-use wiki pages first under a tight line budget using all archived notes", async (t) => {
    const { store, notes, wiki } = makeStores(makeTempDir(t));
    store.writeConfig({ ...DEFAULT_CONFIG, max_context_lines: 25, max_context_bytes: 25600 });
    for (let i = 0; i < 40; i += 1) {
      const note = notes.create({
        body: `Rule for topic-${String(i).padStart(2, "0")}`,
        sessionId: "sess-1",
        tags: [`topic-${String(i).padStart(2, "0")}`],
        status: "verified",
      });
      for (let j = 0; j < i; j += 1) {
        notes.update(note.id, { incrementUse: true });
      }
    }

    const dreamer = new ScriptedDreamer();
    const consolidated = await consolidateWiki(store, dreamer);
    assert.equal(consolidated.notes_archived, 40);
    assert.equal(wiki.list().length, 40);

    const result = await curateContext(store, dreamer);

    assert.equal(result.usage?.within_budget, true);
    assert.equal(result.usage?.lines, 25);
    const promotedSlugs = result.promoted.map((item) => item.replace(/^wiki:/, ""));
    const expectedSlugs = Array.from({ length: 22 }, (_, idx) => `topic-${39 - idx}`);
    assert.deepEqual(promotedSlugs, expectedSlugs);
    for (const slug of expectedSlugs) {
      assert.ok(result.memory_md.includes(`- [[${slug}]] — `));
    }
    for (let i = 0; i < 18; i += 1) {
      assert.ok(!result.memory_md.includes(`[[topic-${String(i).padStart(2, "0")}]]`));
    }
  });

  it("breaks equal wiki scores by ascending slug code point order", () => {
    const slugs = ["zeta", "alpha", "gamma"];
    const result = deterministicCurate({
      budget: { max_context_lines: 4, max_context_bytes: 25600 },
      candidates: slugs.map((slug) => ({
        id: `wiki:${slug}`,
        kind: "wiki",
        slug,
        title: slug,
        body: `# ${slug}\n\nSame summary.`,
        status: "verified",
        use_count: 0,
        source_notes: ["note-20261203-aaaa01"],
        source_events: [],
        updated_at: "2026-12-03T12:00:00Z",
        score: 42.0,
      })),
      all_notes: [{ id: "note-20261203-aaaa01", status: "stale", use_count: 1, source_events: [] }],
      wiki_pages: slugs.map((slug) => ({
        slug,
        title: slug,
        body: `# ${slug}\n\nSame summary.`,
        source_notes: ["note-20261203-aaaa01"],
        source_events: [],
        updated_at: "2026-12-03T12:00:00Z",
      })),
    }) as { promoted: string[]; memory_md: string };

    assert.deepEqual(result.promoted, ["wiki:alpha"]);
    assert.ok(result.memory_md.includes("[[alpha]]"));
    assert.ok(!result.memory_md.includes("[[gamma]]"));
    assert.ok(!result.memory_md.includes("[[zeta]]"));
  });

  it("keeps archived source-note scores for updated wiki pages and preserves prior updated_at", async (t) => {
    const { store, notes, wiki } = makeStores(makeTempDir(t));
    store.writeConfig({ ...DEFAULT_CONFIG, max_context_lines: 4, max_context_bytes: 25600 });
    const high = notes.create({ body: "High value rule", sessionId: "sess-1", status: "stale" });
    for (let i = 0; i < 10; i += 1) {
      notes.update(high.id, { incrementUse: true });
    }
    const low = notes.create({ body: "Low value rule", sessionId: "sess-1", status: "stale" });

    wiki.upsert({ slug: "beta", title: "Beta", body: "# Beta\n\nBeta summary.", sourceNotes: [low.id] });
    wiki.upsert({ slug: "alpha", title: "Alpha", body: "# Alpha\n\nAlpha summary.", sourceNotes: [high.id] });
    const extra = notes.create({ body: "Extra alpha detail", sessionId: "sess-1", tags: ["alpha"] });

    const result = await curateContext(store, new ScriptedDreamer());

    assert.deepEqual(result.wiki_upserted, ["alpha"]);
    assert.ok(result.memory_md.includes("[[alpha]]"));
    assert.ok(!result.memory_md.includes("[[beta]]"));
    assert.deepEqual(result.promoted, ["wiki:alpha"]);

    const direct = deterministicCurate({
      budget: { max_context_lines: 10, max_context_bytes: 25600 },
      all_notes: [
        { id: high.id, status: "stale", use_count: 10, source_events: [] },
        { id: low.id, status: "stale", use_count: 0, source_events: [] },
      ],
      candidates: [
        {
          id: extra.id,
          kind: "note",
          status: "unverified",
          body: "Extra alpha detail",
          tags: ["alpha"],
          score: 5.0,
        },
      ],
      wiki_pages: [
        {
          slug: "alpha",
          title: "Alpha",
          body: "# Alpha\n\nAlpha summary.",
          source_notes: [high.id],
          source_events: [],
          updated_at: "2026-12-01T00:00:00Z",
        },
      ],
    }) as { wiki_pages: Record<string, unknown>[] };
    assert.equal(direct.wiki_pages[0].updated_at, "2026-12-01T00:00:00Z");
  });

  it("is deterministic and idempotent across repeated passes", async (t) => {
    const { store, notes } = makeStores(makeTempDir(t));
    for (let i = 0; i < 30; i += 1) {
      notes.create({
        body: `Rule ${i}: deterministic behavior`,
        sessionId: "sess-1",
        tags: [`tag-${i % 4}`],
        status: i % 2 === 0 ? "verified" : "unverified",
      });
    }

    const dreamer = new ScriptedDreamer();
    const first = await curateContext(store, dreamer);
    const second = await curateContext(store, dreamer);

    assert.equal(first.memory_md, second.memory_md);
    assert.deepEqual(first.promoted, second.promoted);
    assert.deepEqual(second.demoted, []);
    assert.deepEqual(second.wiki_upserted, []);
  });

  it("preserves current MEMORY.md on an empty store", async (t) => {
    const { store } = makeStores(makeTempDir(t));
    const context = new ContextManager(store);
    const result = await curateContext(store, new ScriptedDreamer());
    assert.deepEqual(
      result.toDict(),
      new CurateResult({
        candidates: 0,
        promoted: [],
        demoted: [],
        wiki_upserted: [],
        memory_md: "# Memory Index\n",
        usage: context.measure("# Memory Index\n"),
      }).toDict(),
    );
    assert.deepEqual(deterministicCurate({}), {
      memory_md: "",
      promoted: [],
      demoted: [],
    });
  });
});

describe("curateContext external validation and atomicity", () => {
  for (const [label, memoryMd] of [
    ["201-lines", `# Memory Index\n${Array.from({ length: 200 }, (_, i) => `- line ${i}\n`).join("")}`],
    ["25614-bytes", `# Memory Index\n${"a".repeat(25600)}`],
    ["multibyte-27014-bytes", `# Memory Index\n${"汉".repeat(9000)}`],
  ] as const) {
    it(`rejects over-budget external MEMORY.md without writing (${label})`, async (t) => {
      const { store, notes } = makeStores(makeTempDir(t));
      notes.create({ body: "Some active note", sessionId: "sess-1", status: "verified" });
      const original = "# Memory Index\n\n- keep existing\n";
      const context = new ContextManager(store);
      context.write(original);

      await assert.rejects(
        curateContext(store, scriptedCurate(() => ({ memory_md: memoryMd }))),
        (err: unknown) => {
          assert.ok(err instanceof BudgetExceededError);
          assert.equal(err.usage.within_budget, false);
          return true;
        },
      );
      assert.equal(context.load(), original);
    });
  }

  for (const [label, memoryMd] of [
    ["missing-slug", "# Memory Index\n\n- [[missing]] — dangling\n"],
    ["traversal", "# Memory Index\n\n- [[../escape]] — traversal\n"],
    ["invalid-slug", "# Memory Index\n\n- [[Bad_Slug|Label]] — invalid\n"],
  ] as const) {
    it(`rejects dangling external MEMORY.md links without writing (${label})`, async (t) => {
      const { store, notes } = makeStores(makeTempDir(t));
      notes.create({ body: "Some active note", sessionId: "sess-1", status: "verified" });
      const original = "# Memory Index\n\n- keep existing\n";
      new ContextManager(store).write(original);
      const before = snapshotTree(store);

      await assert.rejects(
        curateContext(store, scriptedCurate(() => ({ memory_md: memoryMd }))),
        (err: unknown) => {
          assert.ok(err instanceof DreamerError);
          assert.match(err.message, /dangling/);
          return true;
        },
      );
      assert.equal(new ContextManager(store).load(), original);
      assert.deepEqual(snapshotTree(store), before);
    });
  }

  it("allows external curator to link to a newly proposed wiki page and demote into it", async (t) => {
    const { store, notes, wiki } = makeStores(makeTempDir(t));
    const note = notes.create({ body: "Detailed demoted content", sessionId: "sess-1", tags: ["new-topic"] });

    const result = await curateContext(
      store,
      scriptedCurate(() => ({
        memory_md: "# Memory Index\n\n## Wiki\n- [[new-topic]] — Detailed summary\n",
        promoted: ["wiki:new-topic"],
        demoted: [note.id],
        wiki_pages: [
          {
            slug: "new-topic",
            title: "New Topic",
            body: `# New Topic\n\n${note.body} (${note.id})`,
            source_notes: [note.id],
            source_events: [],
          },
        ],
      })),
    );

    assert.deepEqual(result.wiki_upserted, ["new-topic"]);
    assert.deepEqual(result.demoted, [note.id]);
    assert.equal(notes.get(note.id).status, "stale");
    assert.deepEqual(wiki.get("new-topic").source_notes, [note.id]);
    assert.equal(new ContextManager(store).load(), result.memory_md);
    assert.deepEqual(new ContextManager(store).brokenLinks(), []);
  });

  it("rejects external unrepresented demotion without writing", async (t) => {
    const { store, notes } = makeStores(makeTempDir(t));
    const note = notes.create({ body: "Important detail", sessionId: "sess-1", tags: ["topic"] });
    const original = "# Memory Index\n\n- keep\n";
    new ContextManager(store).write(original);

    await assert.rejects(
      curateContext(
        store,
        scriptedCurate(() => ({
          memory_md: "# Memory Index\n",
          promoted: [],
          demoted: [note.id],
        })),
      ),
      /not represented/,
    );
    assert.equal(new ContextManager(store).load(), original);
    assert.equal(notes.get(note.id).status, "unverified");
  });

  for (const [label, response] of [
    ["missing-memory-md", {}],
    ["null-memory-md", { memory_md: null }],
    ["numeric-memory-md", { memory_md: 42 }],
    ["string-promoted", { memory_md: "# Memory Index\n", promoted: "all" }],
    ["unknown-demoted", { memory_md: "# Memory Index\n", demoted: ["note-does-not-exist"] }],
  ] as const) {
    it(`rejects malformed external response without writing (${label})`, async (t) => {
      const { store, notes } = makeStores(makeTempDir(t));
      notes.create({ body: "Active note", sessionId: "sess-1", status: "verified" });
      const original = "# Memory Index\n";
      const before = snapshotTree(store);

      await assert.rejects(
        curateContext(store, scriptedCurate(() => response as Record<string, unknown>)),
        DreamerError,
      );
      assert.equal(new ContextManager(store).load(), original);
      assert.deepEqual(snapshotTree(store), before);
    });
  }

  it("rejects dangling links inside proposed wiki pages before any write", async (t) => {
    const { store, notes, wiki } = makeStores(makeTempDir(t));
    const note = notes.create({ body: "Detailed content", sessionId: "sess-1", tags: ["new-page"] });
    const original = "# Memory Index\n\n- keep\n";
    new ContextManager(store).write(original);
    const before = snapshotTree(store);

    await assert.rejects(
      curateContext(
        store,
        scriptedCurate(() => ({
          memory_md: "# Memory Index\n\n- [[new-page]] — Valid pointer to new page\n",
          promoted: ["wiki:new-page"],
          demoted: [note.id],
          wiki_pages: [
            {
              slug: "new-page",
              title: "New Page",
              body: `# New Page\n\n${note.body} (${note.id}). See [[ghost-page]].`,
              source_notes: [note.id],
              source_events: [],
            },
          ],
        })),
      ),
      /ghost-page/,
    );

    assert.deepEqual(wiki.list(), []);
    assert.equal(notes.get(note.id).status, "unverified");
    assert.deepEqual(snapshotTree(store), before);
  });

  it("surfaces audited Mt. Moon west route through consolidate -> curate -> sessionStart", async (t) => {
    const { store, transcripts, notes, wiki } = makeStores(makeTempDir(t));
    const evt = transcripts.append(
      "sess-1",
      "assistant",
      "message",
      "Walking out of PokeCenter at the WEST entrance of Mt. Moon",
      {
        correction: {
          contains: "east side",
          replace_with: "west side",
          reason: "Ground truth west exit",
        },
      },
    );
    const note = notes.create({
      body: "PokeCenter is on the east side",
      sessionId: "sess-1",
      sourceEvents: [`sess-1:${evt.id}`],
      tags: ["mt-moon"],
    });

    const dreamer = new ScriptedDreamer();
    const audit = await auditNotes(store, dreamer);
    assert.equal(audit.corrected, 1);
    const consolidated = await consolidateWiki(store, dreamer);
    assert.deepEqual(consolidated.slugs, ["mt-moon"]);
    const curated = await curateContext(store, dreamer);

    assert.equal(notes.get(note.id).status, "stale");
    assert.ok(wiki.get("mt-moon").body.includes("west side"));
    assert.ok(!curated.memory_md.includes("east side"));
    assert.ok(curated.memory_md.includes("west side"));
    assert.ok(curated.memory_md.includes("- [[mt-moon]] — "));
    assert.deepEqual(extractLinks(curated.memory_md), ["mt-moon"]);

    const bundle = new SessionCapture(store).sessionStart();
    assert.deepEqual(bundle.warnings, []);
    assert.equal(bundle.memory_md, curated.memory_md);
    assert.ok(bundle.memory_md.includes("west side"));
    assert.ok(!bundle.memory_md.includes("east side"));
  });
});

describe("Python parity", () => {
  it("matches Python score_candidate and deterministic_curate across payloads", () => {
    const python = resolvePython();
    const candidates = [
      {
        id: "note-20261203-000001",
        kind: "note",
        status: "verified",
        body: "Always check query plan",
        tags: ["db"],
        use_count: 2,
        source_events: ["s:evt_000001"],
        updated_at: "2026-12-03T12:00:00Z",
        score: 127.5,
      },
      {
        id: "note-20261203-000002",
        kind: "note",
        status: "unverified",
        body: `Long detail ${"数据库索引与查询优化 ".repeat(30)}`,
        tags: ["db"],
        use_count: 0,
        source_events: [],
        updated_at: "2026-12-02T12:00:00Z",
        score: 2.0,
      },
      {
        id: "wiki:alpha",
        kind: "wiki",
        slug: "alpha",
        title: "Alpha",
        body: "# Alpha\n\nAlpha summary.",
        status: "verified",
        use_count: 0,
        source_notes: ["note-20261203-000009"],
        source_events: [],
        updated_at: "2026-12-01T12:00:00Z",
        score: 30.0,
      },
    ];
    const payloads = [
      {},
      {
        budget: { max_context_lines: 8, max_context_bytes: 600 },
        current_memory_md: "# Memory Index\n",
        candidates,
        all_notes: [
          { id: "note-20261203-000009", status: "stale", use_count: 4, source_events: [] },
        ],
        wiki_pages: [
          {
            slug: "alpha",
            title: "Alpha",
            body: "# Alpha\n\nAlpha summary.",
            source_notes: ["note-20261203-000009"],
            source_events: [],
            updated_at: "2026-12-01T12:00:00Z",
          },
        ],
      },
    ];
    const scoreInputs = [
      { kind: "note", status: "verified", use_count: 3, source_events: ["a", "b"], updated_at: "2026-12-03T10:00:00Z" },
      { kind: "note", status: "unverified", use_count: 0, source_events: [], updated_at: "2026-12-03T12:00:00" },
      { kind: "wiki", source_notes: ["n1", "n2"], source_events: ["e1"], updated_at: "2026-12-03T12:00:00+00:00" },
    ];

    const script = [
      "import json, sys",
      "from datetime import datetime, UTC",
      "from mem.dream_curate import score_candidate, deterministic_curate",
      "data = json.load(sys.stdin)",
      "ref = datetime.fromisoformat('2026-12-03T12:00:00+00:00')",
      "scores = [score_candidate(c, reference_time=ref, notes_by_id={'n1': {'status': 'stale', 'use_count': 5}, 'n2': {'status': 'verified', 'use_count': 1}}) for c in data['scores']]",
      "results = [deterministic_curate(p) for p in data['payloads']]",
      "json.dump({'scores': scores, 'results': results}, sys.stdout, ensure_ascii=False)",
    ].join("\n");
    const py = runPythonJson<{ scores: number[]; results: unknown[] }>(python, script, {
      scores: scoreInputs,
      payloads,
    });

    const refMs = Date.parse("2026-12-03T12:00:00Z");
    const tsScores = scoreInputs.map((c) =>
      scoreCandidate(c, {
        referenceTime: refMs,
        notesById: {
          n1: { status: "stale", use_count: 5 },
          n2: { status: "verified", use_count: 1 },
        },
      }),
    );
    assert.deepEqual(tsScores, py.scores);
    assert.deepEqual(payloads.map(deterministicCurate), py.results);
  });

  it("matches Python curate_context results on the same store scenario", async (t) => {
    const python = resolvePython();
    const pyRoot = makeTempDir(t);
    const tsRoot = makeTempDir(t);

    const script = [
      "import json, os, sys",
      "from mem.store import MemStore",
      "from mem.notes import NoteStore",
      "from mem.transcripts import TranscriptStore",
      "from mem.wiki import WikiStore",
      "from mem.llm import ScriptedDreamer",
      "from mem.dream_curate import curate_context",
      "store = MemStore(os.environ['MEM_TEST_ROOT'])",
      "transcripts = TranscriptStore(store)",
      "notes = NoteStore(store)",
      "wiki = WikiStore(store)",
      "evt = transcripts.append('sess-1', 'user', 'feedback', 'Confirmed')",
      "notes.create('Verified database rule', 'sess-1', source_events=[f'sess-1:{evt.id}'], tags=['db'], status='verified', note_id='note-20261203-aaaa01')",
      "notes.create('Unverified db detail', 'sess-1', tags=['db'], note_id='note-20261203-bbbb02')",
      "notes.create('Unverified cache guess', 'sess-1', tags=['cache'], note_id='note-20261203-cccc03')",
      "dreamer = ScriptedDreamer()",
      "first = curate_context(store, dreamer).to_dict()",
      "second = curate_context(store, dreamer).to_dict()",
      "json.dump({'first': first, 'second': second, 'statuses': {n.id: n.status for n in notes.list()}, 'pages': {p.slug: p.body for p in wiki.list()}}, sys.stdout, ensure_ascii=False)",
    ].join("\n");

    const pyProc = spawnSync(python, ["-c", script], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        PYTHONPATH: path.join(REPO_ROOT, "python", "src"),
        MEM_TEST_ROOT: pyRoot,
      },
      encoding: "utf8",
    });
    assert.equal(pyProc.status, 0, pyProc.stderr);
    const pyOutcome = JSON.parse(pyProc.stdout) as Record<string, unknown>;

    const { store, transcripts, notes, wiki } = makeStores(tsRoot);
    const evt = transcripts.append("sess-1", "user", "feedback", "Confirmed");
    notes.create({
      body: "Verified database rule",
      sessionId: "sess-1",
      sourceEvents: [`sess-1:${evt.id}`],
      tags: ["db"],
      status: "verified",
      noteId: "note-20261203-aaaa01",
    });
    notes.create({
      body: "Unverified db detail",
      sessionId: "sess-1",
      tags: ["db"],
      noteId: "note-20261203-bbbb02",
    });
    notes.create({
      body: "Unverified cache guess",
      sessionId: "sess-1",
      tags: ["cache"],
      noteId: "note-20261203-cccc03",
    });
    const dreamer = new ScriptedDreamer();
    const first = (await curateContext(store, dreamer)).toDict();
    const second = (await curateContext(store, dreamer)).toDict();
    const statuses = Object.fromEntries(notes.list().map((n) => [n.id, n.status]));
    const pages = Object.fromEntries(wiki.list().map((p) => [p.slug, p.body]));

    assert.deepEqual({ first, second, statuses, pages }, pyOutcome);
  });
});
