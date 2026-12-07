import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, type TestContext } from "node:test";

import { estimateTokens, type SearchResult } from "../../src/models.js";
import { NoteStore } from "../../src/notes.js";
import {
  DEFAULT_B,
  DEFAULT_K1,
  ELLIPSIS,
  SearchEngine,
  SearchError,
  WIKI_EXPANSION_DECAY,
  tokenize,
  type QueryOptions,
} from "../../src/search.js";
import { MemStore } from "../../src/store.js";
import { TranscriptStore } from "../../src/transcripts.js";
import { WikiStore } from "../../src/wiki.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

function makeTempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "mem-search-test-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeEngine(root: string): SearchEngine {
  return new SearchEngine(new MemStore(root));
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
      ["-c", "import sys; assert sys.version_info >= (3, 11); import mem.search"],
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
  throw new Error("No Python >= 3.11 interpreter could import mem.search");
}

function runPython<T>(python: string, root: string, script: string): T {
  const proc = spawnSync(python, ["-c", script], {
    cwd: REPO_ROOT,
    env: { ...process.env, PYTHONPATH: path.join(REPO_ROOT, "python", "src"), MEM_TEST_ROOT: root },
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(proc.status, 0, proc.stderr);
  return JSON.parse(proc.stdout) as T;
}

function assertScoreClose(actual: number, expected: number, tolerance = 1e-12): void {
  assert.ok(
    Math.abs(actual - expected) <= tolerance * Math.max(1, Math.abs(expected)),
    `expected score ${actual} to be within ${tolerance} of ${expected}`,
  );
}

function assertResultsClose(actual: SearchResult[], expected: SearchResult[]): void {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < actual.length; i += 1) {
    const a = actual[i];
    const e = expected[i];
    assert.deepEqual(
      { ...a, score: 0 },
      { ...e, score: 0 },
      `result ${i} mismatch: ${JSON.stringify(a)} vs ${JSON.stringify(e)}`,
    );
    assertScoreClose(a.score, e.score);
  }
}

describe("constants and tokenize", () => {
  it("exports Python-compatible defaults", () => {
    assert.equal(DEFAULT_K1, 1.5);
    assert.equal(DEFAULT_B, 0.75);
    assert.equal(WIKI_EXPANSION_DECAY, 0.5);
    assert.equal(ELLIPSIS, "…");
  });

  const tokenCases: Array<[string, string[]]> = [
    ["Hello, WORLD_42!", ["hello", "world_42"]],
    ["月见山", ["月", "见", "山"]],
    ["PokeCenter 在 WEST entrance", ["pokecenter", "在", "west", "entrance"]],
    ["snake_case AND hyphen-word", ["snake_case", "and", "hyphen", "word"]],
    ["!!! ??? , .", []],
    ["", []],
    ["  \n\t  ", []],
    ["İıſK", []],
    ["café naïve", ["caf", "na", "ve"]],
    ["🚀 launch_9 🎉", ["launch_9"]],
    ["\u4e00\u9fff\u4f00", ["\u4e00", "\u9fff", "\u4f00"]],
  ];

  for (const [text, expected] of tokenCases) {
    it(`tokenizes ${JSON.stringify(text)} as ${JSON.stringify(expected)}`, () => {
      assert.deepEqual(tokenize(text), expected);
    });
  }

  it("rejects non-string input", () => {
    for (const bad of [null, undefined, 123, ["a"], {}, true]) {
      assert.throws(() => tokenize(bad as string), SearchError);
    }
  });
});

describe("BM25 ranking and reference scores", () => {
  it("ranks term frequency and excludes non-matches", (t) => {
    const store = new MemStore(makeTempDir(t));
    const notes = new NoteStore(store);
    const high = notes.create({ body: "python python python programming", sessionId: "sess-1" });
    const low = notes.create({ body: "python programming", sessionId: "sess-1" });
    notes.create({ body: "cooking pasta recipe", sessionId: "sess-1" });

    const results = new SearchEngine(store).query("python");

    assert.deepEqual(
      results.map((r) => r.doc_id),
      [`note:${high.id}`, `note:${low.id}`],
    );
    assert.ok(results[0].score > results[1].score && results[1].score > 0);
    assert.ok(results.every((r) => r.layer === "note"));
  });

  it("normalizes document length to prefer concise documents", (t) => {
    const store = new MemStore(makeTempDir(t));
    const notes = new NoteStore(store);
    const concise = notes.create({ body: "python guide", sessionId: "sess-1" });
    const verbose = notes.create({
      body: `python ${Array.from({ length: 200 }, (_, i) => `filler${i}`).join(" ")}`,
      sessionId: "sess-1",
    });

    const results = new SearchEngine(store).query("python");

    assert.deepEqual(
      results.map((r) => r.doc_id),
      [`note:${concise.id}`, `note:${verbose.id}`],
    );
    assert.ok(results[0].score > results[1].score);
  });

  it("matches the exact BM25 formula with k1=1.5, b=0.75, and Lucene IDF", (t) => {
    const store = new MemStore(makeTempDir(t));
    const notes = new NoteStore(store);
    const n1 = notes.create({ body: "python python code", sessionId: "sess-1" });
    const n2 = notes.create({ body: "python tutorial", sessionId: "sess-1" });
    notes.create({ body: "cooking pasta", sessionId: "sess-1" });

    const k1 = 1.5;
    const b = 0.75;
    const avgdl = (3 + 2 + 2) / 3;
    const idf = Math.log(1.0 + (3 - 2 + 0.5) / (2 + 0.5));
    const expectedN1 = (idf * (2 * (k1 + 1))) / (2 + k1 * (1 - b + b * (3 / avgdl)));
    const expectedN2 = (idf * (1 * (k1 + 1))) / (1 + k1 * (1 - b + b * (2 / avgdl)));

    const results = new SearchEngine(store).query("python");

    assert.deepEqual(
      results.map((r) => r.doc_id),
      [`note:${n1.id}`, `note:${n2.id}`],
    );
    assertScoreClose(results[0].score, expectedN1);
    assertScoreClose(results[1].score, expectedN2);
  });

  it("keeps IDF non-negative in tiny corpora and weighs rare terms above common terms", (t) => {
    const store = new MemStore(makeTempDir(t));
    const notes = new NoteStore(store);
    const both = notes.create({ body: "common rare", sessionId: "sess-1" });
    notes.create({ body: "common", sessionId: "sess-1" });
    notes.create({ body: "common other1", sessionId: "sess-1" });
    notes.create({ body: "common other2", sessionId: "sess-1" });

    const results = new SearchEngine(store).query("common rare");

    assert.equal(results.length, 4);
    assert.equal(results[0].doc_id, `note:${both.id}`);
    for (const r of results) {
      assert.ok(r.score > 0);
      if (r !== results[0]) {
        assert.ok(results[0].score > r.score);
      }
    }
  });

  it("supports custom k1 and b parameters", (t) => {
    const store = new MemStore(makeTempDir(t));
    const notes = new NoteStore(store);
    const longDoc = notes.create({ body: "alpha alpha beta gamma delta", sessionId: "sess-1" });
    const shortDoc = notes.create({ body: "alpha beta", sessionId: "sess-1" });

    const noLengthNorm = new SearchEngine(store, { b: 0 }).query("alpha");
    const avgdl = (5 + 2) / 2;
    const idf = Math.log(1 + (2 - 2 + 0.5) / (2 + 0.5));
    assertScoreClose(noLengthNorm[0].score, (idf * (2 * 2.5)) / (2 + 1.5));
    assertScoreClose(noLengthNorm[1].score, (idf * 2.5) / (1 + 1.5));
    assert.equal(noLengthNorm[0].doc_id, `note:${longDoc.id}`);
    assert.equal(noLengthNorm[1].doc_id, `note:${shortDoc.id}`);

    const tfSaturated = new SearchEngine(store, { k1: 0 }).query("alpha");
    assertScoreClose(tfSaturated[0].score, idf);
    assertScoreClose(tfSaturated[1].score, idf);

    const custom = new SearchEngine(store, { k1: 2, b: 0.5 }).query("alpha");
    assertScoreClose(custom[0].score, (idf * (2 * 3)) / (2 + 2 * (0.5 + 0.5 * (5 / avgdl))));
    assertScoreClose(custom[1].score, (idf * 3) / (1 + 2 * (0.5 + 0.5 * (2 / avgdl))));
  });
});

describe("Chinese and Wiki retrieval", () => {
  it("matches Chinese queries across notes and wiki and supports mixed queries", (t) => {
    const store = new MemStore(makeTempDir(t));
    const notes = new NoteStore(store);
    const target = notes.create({ body: "月见山的宝可梦中心在西侧入口", sessionId: "sess-1" });
    notes.create({ body: "今天天气很好，适合出去散步", sessionId: "sess-1" });
    new WikiStore(store).upsert({
      slug: "mt-moon",
      title: "月见山",
      body: "月见山有一个宝可梦中心。",
      sourceEvents: ["sess-1:evt_000002"],
    });

    const engine = new SearchEngine(store);
    const results = engine.query("月见山");
    assert.deepEqual(new Set(results.map((r) => r.doc_id)), new Set([`note:${target.id}`, "wiki:mt-moon"]));
    assert.equal(results.length, 2);

    const partial = engine.query("PokeCenter 西侧");
    assert.deepEqual(
      partial.map((r) => r.doc_id),
      [`note:${target.id}`],
    );

    const bothTerms = notes.create({ body: "PokeCenter 位于西侧", sessionId: "sess-1" });
    const mixedHit = engine.query("PokeCenter 西侧");
    assert.deepEqual(
      mixedHit.map((r) => r.doc_id),
      [`note:${bothTerms.id}`, `note:${target.id}`],
    );
    assert.equal(mixedHit[0].snippet, "PokeCenter 位于西侧");
    assert.deepEqual(engine.query("恐龙"), []);
  });

  it("indexes wiki titles and returns provenance for wiki and note hits", (t) => {
    const store = new MemStore(makeTempDir(t));
    new WikiStore(store).upsert({
      slug: "mt-moon",
      title: "Mt. Moon",
      body: "The PokeCenter is at the WEST entrance.",
      sourceEvents: ["sess-1:evt_000003", "sess-1:evt_000004"],
    });
    const note = new NoteStore(store).create({
      body: "Always verify the landmark against transcripts.",
      sessionId: "sess-1",
      sourceEvents: ["sess-1:evt_000001"],
      status: "verified",
    });

    const engine = new SearchEngine(store);
    const wikiHits = engine.query("Mt. Moon");
    assert.equal(wikiHits.length, 1);
    assert.deepEqual(wikiHits[0], {
      doc_id: "wiki:mt-moon",
      layer: "wiki",
      title: "Mt. Moon",
      snippet: "The PokeCenter is at the WEST entrance.",
      score: wikiHits[0].score,
      source_events: ["sess-1:evt_000003", "sess-1:evt_000004"],
    });
    assert.ok(wikiHits[0].score > 0);

    const noteHits = engine.query("landmark");
    assert.equal(noteHits.length, 1);
    assert.equal(noteHits[0].doc_id, `note:${note.id}`);
    assert.equal(noteHits[0].layer, "note");
    assert.equal(noteHits[0].title, note.id);
    assert.equal(noteHits[0].snippet, note.body);
    assert.deepEqual(noteHits[0].source_events, ["sess-1:evt_000001"]);
  });

  it("performs 1-hop wiki expansion with 0.5x decay, cycle-safe dedup, and lexical-only opt-out", (t) => {
    const store = new MemStore(makeTempDir(t));
    const wiki = new WikiStore(store);
    wiki.upsert({
      slug: "mt-moon",
      title: "Mt. Moon",
      body: "Route via [[pokecenter]] and [[summit]] and [[missing-page]].",
      sourceEvents: ["sess-1:evt_000001"],
    });
    wiki.upsert({
      slug: "pokecenter",
      title: "PokeCenter",
      body: "Healing at the west entrance. See [[cave]].",
      sourceEvents: ["sess-1:evt_000002"],
    });
    wiki.upsert({
      slug: "cave",
      title: "Cave",
      body: "Two hops away from the query.",
      sourceEvents: ["sess-1:evt_000003"],
    });
    wiki.upsert({
      slug: "summit",
      title: "Summit",
      body: "Mt. Moon summit.",
      sourceEvents: ["sess-1:evt_000004"],
    });
    wiki.upsert({ slug: "unrelated", title: "Unrelated", body: "Pasta recipe." });

    const engine = new SearchEngine(store);
    const expanded = engine.query("Mt. Moon");
    const byId = new Map(expanded.map((r) => [r.doc_id, r]));

    assert.deepEqual(new Set(byId.keys()), new Set(["wiki:mt-moon", "wiki:summit", "wiki:pokecenter"]));
    assert.equal(expanded.length, 3);
    const mtMoon = byId.get("wiki:mt-moon")!;
    const summit = byId.get("wiki:summit")!;
    const pokecenter = byId.get("wiki:pokecenter")!;
    assert.ok(summit.score > pokecenter.score);
    assertScoreClose(pokecenter.score, 0.5 * mtMoon.score);
    assert.deepEqual(pokecenter.source_events, ["sess-1:evt_000002"]);
    assert.deepEqual(
      expanded.map((r) => r.doc_id),
      [...expanded].sort((a, b) => b.score - a.score || a.doc_id.localeCompare(b.doc_id)).map((r) => r.doc_id),
    );

    const lexicalOnly = engine.query("Mt. Moon", { expandWiki: false });
    assert.deepEqual(new Set(lexicalOnly.map((r) => r.doc_id)), new Set(["wiki:mt-moon", "wiki:summit"]));
    assertScoreClose(lexicalOnly.find((r) => r.doc_id === "wiki:summit")!.score, summit.score);
    assert.ok(summit.score > 0.5 * mtMoon.score);
  });

  it("terminates on cyclic wiki links and self-links without duplicating results", (t) => {
    const store = new MemStore(makeTempDir(t));
    const wiki = new WikiStore(store);
    wiki.upsert({ slug: "page-a", title: "Alpha", body: "loopstart [[page-b]] [[page-a]] [[index]]" });
    wiki.upsert({ slug: "page-b", title: "Beta", body: "back to [[page-a]] and [[page-b]]" });
    wiki.upsert({ slug: "page-c", title: "Gamma", body: "also points to [[page-b]]" });

    const expanded = new SearchEngine(store).query("loopstart");
    assert.deepEqual(
      expanded.map((r) => r.doc_id),
      ["wiki:page-a", "wiki:page-b"],
    );
    assert.equal(new Set(expanded.map((r) => r.doc_id)).size, expanded.length);
    assertScoreClose(expanded[1].score, 0.5 * expanded[0].score);
  });

  it("keeps the highest parent score for shared targets and never downgrades lexical hits", (t) => {
    const store = new MemStore(makeTempDir(t));
    const wiki = new WikiStore(store);
    wiki.upsert({ slug: "strong", title: "Strong", body: "rareword rareword rareword [[shared]] [[lexical]]" });
    wiki.upsert({ slug: "weak", title: "Weak", body: "rareword [[shared]]" });
    wiki.upsert({
      slug: "shared",
      title: "Shared",
      body: "No query terms here.",
      sourceEvents: ["sess-1:evt_000009"],
    });
    wiki.upsert({ slug: "lexical", title: "Lexical", body: "rareword rareword" });

    const results = new SearchEngine(store).query("rareword");
    const byId = new Map(results.map((r) => [r.doc_id, r]));

    assert.deepEqual(
      new Set(byId.keys()),
      new Set(["wiki:strong", "wiki:weak", "wiki:shared", "wiki:lexical"]),
    );
    assertScoreClose(byId.get("wiki:shared")!.score, 0.5 * byId.get("wiki:strong")!.score);
    assert.ok(byId.get("wiki:lexical")!.score > 0.5 * byId.get("wiki:strong")!.score);
  });
});

describe("transcript opt-in and corpus statistics", () => {
  it("excludes transcripts by default and includes them with provenance when opted in", (t) => {
    const store = new MemStore(makeTempDir(t));
    const note = new NoteStore(store).create({ body: "quantum note", sessionId: "sess-1" });
    const transcripts = new TranscriptStore(store);
    const event = transcripts.append("sess-1", "user", "message", "quantum entanglement 隧道");
    transcripts.append("sess-1", "assistant", "message", "unrelated reply");

    const engine = new SearchEngine(store);
    const defaultHits = engine.query("quantum");
    assert.deepEqual(
      defaultHits.map((r) => r.doc_id),
      [`note:${note.id}`],
    );

    const optedIn = engine.query("quantum", { includeTranscripts: true });
    const byId = new Map(optedIn.map((r) => [r.doc_id, r]));
    assert.deepEqual(new Set(byId.keys()), new Set([`note:${note.id}`, "transcript:sess-1:evt_000001"]));
    const transcriptHit = byId.get("transcript:sess-1:evt_000001")!;
    assert.equal(transcriptHit.layer, "transcript");
    assert.equal(transcriptHit.title, "sess-1:evt_000001");
    assert.equal(transcriptHit.snippet, "quantum entanglement 隧道");
    assert.deepEqual(transcriptHit.source_events, ["sess-1:evt_000001"]);

    const chineseHits = engine.query("隧道", { includeTranscripts: true });
    assert.deepEqual(
      chineseHits.map((r) => r.doc_id),
      ["transcript:sess-1:evt_000001"],
    );
    assert.deepEqual(engine.query("隧道"), []);
    assert.ok(byId.get(`note:${note.id}`)!.score > 0);
    assert.equal(event.id, "evt_000001");
  });

  it("does not let transcripts affect default BM25 statistics", (t) => {
    const store = new MemStore(makeTempDir(t));
    const notes = new NoteStore(store);
    notes.create({ body: "alpha beta", sessionId: "sess-1" });
    notes.create({ body: "alpha gamma", sessionId: "sess-1" });
    const engine = new SearchEngine(store);
    const baseline = engine.query("alpha");

    const transcripts = new TranscriptStore(store);
    for (let i = 0; i < 20; i += 1) {
      transcripts.append("sess-noise", "user", "message", `noise ${i} alpha delta`);
    }

    assert.deepEqual(engine.query("alpha"), baseline);
  });

  it("breaks score ties by code-point order of doc_id", (t) => {
    const store = new MemStore(makeTempDir(t));
    const noteB = new NoteStore(store).create({
      body: "alpha beta gamma",
      sessionId: "sess-1",
      noteId: "note-20261203-bbbbbb",
    });
    const noteA = new NoteStore(store).create({
      body: "alpha beta gamma",
      sessionId: "sess-1",
      noteId: "note-20261203-aaaaaa",
    });
    new WikiStore(store).upsert({ slug: "alpha-page", title: "gamma", body: "alpha beta" });

    const results = new SearchEngine(store).query("alpha beta");

    assert.deepEqual(
      results.map((r) => r.doc_id),
      [`note:${noteA.id}`, `note:${noteB.id}`, "wiki:alpha-page"],
    );
    assertScoreClose(results[0].score, results[1].score);
    assertScoreClose(results[1].score, results[2].score);
  });

  it("caps results at limit", (t) => {
    const store = new MemStore(makeTempDir(t));
    const notes = new NoteStore(store);
    for (let i = 0; i < 5; i += 1) {
      notes.create({ body: `searchable item ${i}`, sessionId: "sess-1" });
    }
    assert.equal(new SearchEngine(store).query("searchable", { limit: 3 }).length, 3);
  });
});

describe("stale note filtering and opt-in", () => {
  it("excludes stale notes by default so consolidated wiki pages are not duplicated", (t) => {
    const store = new MemStore(makeTempDir(t));
    const notes = new NoteStore(store);
    const staleRule = notes.create({
      body: "PostgreSQL NULL comparison: use IS NULL in WHERE clauses.",
      sessionId: "sess-1",
      status: "stale",
    });
    const verifiedNote = notes.create({
      body: "PostgreSQL verified index guidance.",
      sessionId: "sess-1",
      status: "verified",
    });
    const unverifiedNote = notes.create({
      body: "PostgreSQL unverified tuning hypothesis.",
      sessionId: "sess-1",
      status: "unverified",
    });
    const staleOnly = notes.create({
      body: "Archived obsidian token only in stale note.",
      sessionId: "sess-1",
      status: "stale",
    });
    new WikiStore(store).upsert({
      slug: "rule-null-comparison",
      title: "Rule Null Comparison",
      body: "PostgreSQL NULL comparison: use IS NULL in WHERE clauses.",
      sourceNotes: [staleRule.id],
    });

    const engine = new SearchEngine(store);

    const ruleHits = engine.query("IS NULL WHERE clauses");
    assert.deepEqual(
      ruleHits.map((r) => r.doc_id),
      ["wiki:rule-null-comparison"],
    );

    const activeHits = engine.query("PostgreSQL");
    assert.deepEqual(
      new Set(activeHits.map((r) => r.doc_id)),
      new Set([`note:${verifiedNote.id}`, `note:${unverifiedNote.id}`, "wiki:rule-null-comparison"]),
    );
    assert.ok(activeHits.every((r) => r.doc_id !== `note:${staleRule.id}`));

    assert.deepEqual(engine.query("obsidian"), []);
    const staleIncluded = engine.query("obsidian", { includeStale: true });
    assert.deepEqual(
      staleIncluded.map((r) => r.doc_id),
      [`note:${staleOnly.id}`],
    );

    const ruleHitsWithStale = engine.query("IS NULL WHERE clauses", { includeStale: true });
    assert.deepEqual(
      new Set(ruleHitsWithStale.map((r) => r.doc_id)),
      new Set(["wiki:rule-null-comparison", `note:${staleRule.id}`]),
    );
  });

  it("excludes stale notes from default BM25 corpus stats and includes them when includeStale is true", (t) => {
    const store = new MemStore(makeTempDir(t));
    const notes = new NoteStore(store);
    const activeA = notes.create({ body: "alpha beta", sessionId: "sess-1", status: "verified" });
    const activeB = notes.create({ body: "alpha gamma", sessionId: "sess-1", status: "unverified" });
    const engine = new SearchEngine(store);
    const baseline = engine.query("alpha");

    for (let i = 0; i < 10; i += 1) {
      notes.create({
        body: `stale noise ${i} alpha delta filler${i}`,
        sessionId: "sess-1",
        status: "stale",
      });
    }

    assert.deepEqual(engine.query("alpha"), baseline);

    const withStale = engine.query("alpha", { includeStale: true, limit: 20 });
    assert.equal(withStale.length, 12);
    const totalDocs = 12;
    const df = 12;
    const avgdl = (2 + 2 + 10 * 6) / totalDocs;
    const idf = Math.log(1.0 + (totalDocs - df + 0.5) / (df + 0.5));
    const expectedActiveScore =
      (idf * (1 * (DEFAULT_K1 + 1.0))) / (1 + DEFAULT_K1 * (1.0 - DEFAULT_B + DEFAULT_B * (2 / avgdl)));
    const activeHitA = withStale.find((r) => r.doc_id === `note:${activeA.id}`);
    const activeHitB = withStale.find((r) => r.doc_id === `note:${activeB.id}`);
    assert.ok(activeHitA && activeHitB);
    assertScoreClose(activeHitA.score, expectedActiveScore);
    assertScoreClose(activeHitB.score, expectedActiveScore);
    assert.notEqual(activeHitA.score, baseline[0].score);
  });
});

describe("empty queries and snippet token budgets", () => {
  it("returns [] for empty, whitespace, punctuation, and zero-score queries", (t) => {
    const store = new MemStore(makeTempDir(t));
    new NoteStore(store).create({ body: "real content here", sessionId: "sess-1" });
    const engine = new SearchEngine(store);
    for (const query of ["", "   ", "\n\t", "!!!", "???", "nonexistentterm", "不存在"]) {
      assert.deepEqual(engine.query(query), []);
    }
  });

  it("returns [] for an empty store, limit=0, or maxTokens=0", (t) => {
    const engine = makeEngine(makeTempDir(t));
    assert.deepEqual(engine.query("anything"), []);
    new NoteStore(engine.store).create({ body: "anything here", sessionId: "sess-1" });
    assert.deepEqual(engine.query("anything", { limit: 0 }), []);
    assert.deepEqual(engine.query("anything", { maxTokens: 0 }), []);
  });

  it("truncates a single long note at a word boundary within budget", (t) => {
    const store = new MemStore(makeTempDir(t));
    const words = Array.from({ length: 120 }, (_, i) => `word${i}`);
    new NoteStore(store).create({ body: words.join(" "), sessionId: "sess-1" });

    const budget = 25;
    const results = new SearchEngine(store).query("word0", { maxTokens: budget });

    assert.equal(results.length, 1);
    const snippet = results[0].snippet;
    const totalTokens = results.reduce((sum, r) => sum + estimateTokens(r.snippet), 0);
    assert.ok(totalTokens > 0 && totalTokens <= budget);
    assert.ok(snippet.endsWith("…"));
    const lastWord = snippet.slice(0, -1).split(" ").at(-1);
    assert.ok(lastWord && words.includes(lastWord));
  });

  it("packs multiple results greedily and truncates the overflowing result", (t) => {
    const store = new MemStore(makeTempDir(t));
    const notes = new NoteStore(store);
    const secondWords = Array.from({ length: 40 }, (_, i) => `second${i}`);
    const thirdWords = Array.from({ length: 40 }, (_, i) => `third${i}`);
    notes.create({ body: "commonterm first0 first1", sessionId: "sess-1", noteId: "note-20261203-000001" });
    notes.create({
      body: `commonterm ${secondWords.join(" ")}`,
      sessionId: "sess-1",
      noteId: "note-20261203-000002",
    });
    notes.create({
      body: `commonterm ${thirdWords.join(" ")}`,
      sessionId: "sess-1",
      noteId: "note-20261203-000003",
    });

    const budget = 35;
    const results = new SearchEngine(store).query("commonterm", { maxTokens: budget });

    assert.equal(results.length, 2);
    assert.equal(results[0].doc_id, "note:note-20261203-000001");
    assert.equal(results[1].doc_id, "note:note-20261203-000002");
    assert.equal(results[0].snippet, "commonterm first0 first1");
    assert.ok(results[1].snippet.startsWith("commonterm second0"));
    assert.ok(results[1].snippet.endsWith("…"));
    const totalTokens = results.reduce((sum, r) => sum + estimateTokens(r.snippet), 0);
    assert.ok(totalTokens <= budget);
    assert.ok(results[0].score > results[1].score);
  });

  it("centers long-document snippets around the query match with leading and trailing ellipses", (t) => {
    const store = new MemStore(makeTempDir(t));
    const prefix = Array.from({ length: 150 }, (_, i) => `padding${i}`).join(" ");
    const suffix = Array.from({ length: 50 }, (_, i) => `tail${i}`).join(" ");
    new NoteStore(store).create({
      body: `${prefix} PokeCenter west entrance ${suffix}`,
      sessionId: "sess-1",
    });

    const results = new SearchEngine(store).query("PokeCenter", { maxTokens: 30 });

    assert.equal(results.length, 1);
    const snippet = results[0].snippet;
    assert.ok(snippet.includes("PokeCenter"));
    assert.ok(snippet.startsWith("…"));
    assert.ok(snippet.endsWith("…"));
    assert.ok(estimateTokens(snippet) <= 30);
  });

  it("truncates long CJK snippets at character boundaries within budget", (t) => {
    const store = new MemStore(makeTempDir(t));
    new NoteStore(store).create({ body: "月见山" + "宝可梦中心在西侧入口".repeat(30), sessionId: "sess-1" });

    const results = new SearchEngine(store).query("月见山", { maxTokens: 12 });

    assert.equal(results.length, 1);
    assert.ok(results[0].snippet.startsWith("月见山"));
    assert.ok(results[0].snippet.endsWith("…"));
    assert.ok(estimateTokens(results[0].snippet) <= 12);
  });

  it("hard-truncates a single very long word and handles emoji by code point", (t) => {
    const store = new MemStore(makeTempDir(t));
    const notes = new NoteStore(store);
    notes.create({ body: "supercalifragilisticexpialidocious", sessionId: "sess-1" });
    notes.create({ body: `${"🚀".repeat(60)} PokeCenter ${"🎉".repeat(60)}`, sessionId: "sess-1" });

    const engine = new SearchEngine(store);
    const hard = engine.query("supercalifragilisticexpialidocious", { maxTokens: 4 });
    assert.equal(hard.length, 1);
    assert.ok(hard[0].snippet.endsWith("…"));
    assert.ok(estimateTokens(hard[0].snippet) <= 4);

    const emoji = engine.query("PokeCenter", { maxTokens: 20 });
    assert.equal(emoji.length, 1);
    assert.ok(emoji[0].snippet.includes("PokeCenter"));
    assert.ok(emoji[0].snippet.startsWith("…"));
    assert.ok(emoji[0].snippet.endsWith("…"));
    assert.ok(estimateTokens(emoji[0].snippet) <= 20);
    assert.ok(!emoji[0].snippet.includes("\uFFFD"));
  });

  it("returns [] when budget is too small and preserves empty wiki bodies", (t) => {
    const store = new MemStore(makeTempDir(t));
    new NoteStore(store).create({ body: "hello world", sessionId: "sess-1" });
    const wiki = new WikiStore(store);
    wiki.upsert({ slug: "mt-moon", title: "Mt. Moon", body: "See [[empty-page]]." });
    wiki.upsert({
      slug: "empty-page",
      title: "Empty Page",
      body: "",
      sourceEvents: ["sess-1:evt_000005"],
    });

    const engine = new SearchEngine(store);
    assert.deepEqual(engine.query("hello", { maxTokens: 1 }), []);

    const results = engine.query("Mt. Moon");
    const byId = new Map(results.map((r) => [r.doc_id, r]));
    assert.deepEqual(new Set(byId.keys()), new Set(["wiki:mt-moon", "wiki:empty-page"]));
    assert.equal(byId.get("wiki:empty-page")!.snippet, "");
    assert.deepEqual(byId.get("wiki:empty-page")!.source_events, ["sess-1:evt_000005"]);
  });

  it("collapses Unicode whitespace in snippets and never exceeds maxTokens across budgets", (t) => {
    const store = new MemStore(makeTempDir(t));
    new NoteStore(store).create({
      body: "  alpha\u00a0\u3000beta\u0085gamma\u2028delta  ",
      sessionId: "sess-1",
    });
    const results = new SearchEngine(store).query("alpha");
    assert.equal(results[0].snippet, "alpha beta gamma delta");

    for (let budget = 1; budget <= 60; budget += 1) {
      const packed = new SearchEngine(store).query("alpha", { maxTokens: budget });
      const used = packed.reduce((sum, r) => sum + estimateTokens(r.snippet), 0);
      assert.ok(used <= budget, `budget ${budget} exceeded by ${used}`);
    }
  });
});

describe("argument validation", () => {
  it("rejects invalid query arguments", (t) => {
    const engine = makeEngine(makeTempDir(t));
    for (const limit of [-1, 1.5, true, "3", NaN, Infinity]) {
      assert.throws(() => engine.query("q", { limit: limit as number }), /limit/);
    }
    for (const maxTokens of [-1, 1.5, true, "10", NaN, Infinity]) {
      assert.throws(() => engine.query("q", { maxTokens: maxTokens as number }), /maxTokens/);
    }
    assert.throws(() => engine.query("q", { includeTranscripts: "yes" as unknown as boolean }), /includeTranscripts/);
    assert.throws(() => engine.query("q", { includeTranscripts: 1 as unknown as boolean }), /includeTranscripts/);
    for (const bad of ["yes", 1, 0, null, {}]) {
      assert.throws(
        () => engine.query("q", { includeStale: bad as unknown as boolean }),
        (err: unknown) => err instanceof SearchError && /includeStale/.test(err.message),
      );
    }
    assert.throws(() => engine.query("q", { expandWiki: "no" as unknown as boolean }), /expandWiki/);
    assert.throws(() => engine.query("q", { expandWiki: 0 as unknown as boolean }), /expandWiki/);
    assert.throws(() => engine.query(null as unknown as string), /text/);
    assert.throws(() => engine.query("q", [] as unknown as QueryOptions), /options/);
  });

  it("rejects invalid constructor arguments and BM25 parameters", (t) => {
    const root = makeTempDir(t);
    const store = new MemStore(root);
    assert.throws(() => new SearchEngine({} as MemStore), /MemStore/);
    for (const k1 of [-0.1, NaN, true, Infinity]) {
      assert.throws(() => new SearchEngine(store, { k1: k1 as number }), /k1/);
    }
    for (const b of [-0.1, 1.1, NaN, Infinity, false]) {
      assert.throws(() => new SearchEngine(store, { b: b as number }), /b/);
    }
  });
});

describe("Python parity", () => {
  it("matches Python tokenize across ASCII, CJK, and Unicode edge cases", (t) => {
    const python = resolvePython();
    const root = makeTempDir(t);
    const samples = [
      "Hello, WORLD_42!",
      "月见山",
      "PokeCenter 在 WEST entrance",
      "snake_case AND hyphen-word",
      "!!! ??? , .",
      "",
      "  \n\t  ",
      "İıſK",
      "café naïve 🚀 launch_9",
      "\u4e00\u9fff\u4f00",
    ];
    const pyTokens = runPython<string[]>(
      python,
      root,
      [
        "import json, os",
        "from mem.search import tokenize",
        `samples = ${JSON.stringify(samples)}`,
        "print(json.dumps([tokenize(s) for s in samples], ensure_ascii=False))",
      ].join("\n"),
    );
    assert.deepEqual(samples.map((s) => tokenize(s)), pyTokens);
  });

  it("matches Python SearchEngine results across ranking, expansion, transcripts, and budgets", (t) => {
    const python = resolvePython();
    const pyRoot = makeTempDir(t);
    const tsRoot = makeTempDir(t);

    const pyResults = runPython<{
      queries: Array<{ text: string; options: Record<string, unknown>; results: SearchResult[] }>;
    }>(
      python,
      pyRoot,
      [
        "import json, os",
        "from mem.store import MemStore",
        "from mem.notes import NoteStore",
        "from mem.wiki import WikiStore",
        "from mem.transcripts import TranscriptStore",
        "from mem.search import SearchEngine",
        "store = MemStore(os.environ['MEM_TEST_ROOT'])",
        "notes = NoteStore(store)",
        "notes.create('python python code', 'sess-1', source_events=['sess-1:evt_000001'], note_id='note-20261203-000101')",
        "notes.create('python tutorial', 'sess-1', note_id='note-20261203-000102')",
        "notes.create('月见山的宝可梦中心在西侧入口', 'sess-1', note_id='note-20261203-000103')",
        "notes.create('commonterm first0 first1', 'sess-1', note_id='note-20261203-000001')",
        "notes.create('commonterm ' + ' '.join(f'second{i}' for i in range(40)), 'sess-1', note_id='note-20261203-000002')",
        "notes.create(' '.join(f'padding{i}' for i in range(150)) + ' PokeCenter west entrance ' + '🚀' * 30, 'sess-1', note_id='note-20261203-000104')",
        "wiki = WikiStore(store)",
        "wiki.upsert('mt-moon', 'Mt. Moon', 'Route via [[pokecenter]] and [[summit]] and [[missing-page]].', source_events=['sess-1:evt_000001'])",
        "wiki.upsert('pokecenter', 'PokeCenter', 'Healing at the west entrance. See [[cave]] and [[mt-moon]].', source_events=['sess-1:evt_000002'])",
        "wiki.upsert('cave', 'Cave', 'Two hops away from the query.')",
        "wiki.upsert('summit', 'Summit', 'Mt. Moon summit.')",
        "wiki.upsert('empty-page', 'Empty Page', '', source_events=['sess-1:evt_000005'])",
        "wiki.upsert('mt-moon-empty-link', 'Mt Moon Empty', 'See [[empty-page]].')",
        "tr = TranscriptStore(store)",
        "tr.append('sess-1', 'user', 'message', 'quantum entanglement 隧道')",
        "tr.append('sess-2', 'assistant', 'message', 'python in transcripts')",
        "cases = [",
        "  ('python', {}),",
        "  ('月见山', {}),",
        "  ('PokeCenter 西侧', {}),",
        "  ('Mt. Moon', {}),",
        "  ('Mt. Moon', {'expand_wiki': False}),",
        "  ('Mt Moon Empty', {}),",
        "  ('quantum', {}),",
        "  ('quantum', {'include_transcripts': True}),",
        "  ('隧道', {'include_transcripts': True}),",
        "  ('commonterm', {'max_tokens': 35}),",
        "  ('PokeCenter', {'max_tokens': 30}),",
        "  ('PokeCenter', {'max_tokens': 8}),",
        "  ('python', {'k1': 0.8, 'b': 0.4, 'limit': 4}),",
        "  ('', {}),",
        "  ('不存在', {}),",
        "]",
        "engine_results = []",
        "for q, opts in cases:",
        "  eng = SearchEngine(store, k1=opts.get('k1', 1.5), b=opts.get('b', 0.75))",
        "  res = eng.query(q, limit=opts.get('limit', 10), include_transcripts=opts.get('include_transcripts', False), expand_wiki=opts.get('expand_wiki', True), max_tokens=opts.get('max_tokens', 2000))",
        "  engine_results.append({'text': q, 'options': opts, 'results': [r.to_dict() for r in res]})",
        "print(json.dumps({'queries': engine_results}, ensure_ascii=False))",
      ].join("\n"),
    );

    const notes = new NoteStore(new MemStore(tsRoot));
    notes.create({
      body: "python python code",
      sessionId: "sess-1",
      sourceEvents: ["sess-1:evt_000001"],
      noteId: "note-20261203-000101",
    });
    notes.create({ body: "python tutorial", sessionId: "sess-1", noteId: "note-20261203-000102" });
    notes.create({
      body: "月见山的宝可梦中心在西侧入口",
      sessionId: "sess-1",
      noteId: "note-20261203-000103",
    });
    notes.create({ body: "commonterm first0 first1", sessionId: "sess-1", noteId: "note-20261203-000001" });
    notes.create({
      body: `commonterm ${Array.from({ length: 40 }, (_, i) => `second${i}`).join(" ")}`,
      sessionId: "sess-1",
      noteId: "note-20261203-000002",
    });
    notes.create({
      body: `${Array.from({ length: 150 }, (_, i) => `padding${i}`).join(" ")} PokeCenter west entrance ${"🚀".repeat(30)}`,
      sessionId: "sess-1",
      noteId: "note-20261203-000104",
    });
    const wiki = new WikiStore(notes.store);
    wiki.upsert({
      slug: "mt-moon",
      title: "Mt. Moon",
      body: "Route via [[pokecenter]] and [[summit]] and [[missing-page]].",
      sourceEvents: ["sess-1:evt_000001"],
    });
    wiki.upsert({
      slug: "pokecenter",
      title: "PokeCenter",
      body: "Healing at the west entrance. See [[cave]] and [[mt-moon]].",
      sourceEvents: ["sess-1:evt_000002"],
    });
    wiki.upsert({ slug: "cave", title: "Cave", body: "Two hops away from the query." });
    wiki.upsert({ slug: "summit", title: "Summit", body: "Mt. Moon summit." });
    wiki.upsert({ slug: "empty-page", title: "Empty Page", body: "", sourceEvents: ["sess-1:evt_000005"] });
    wiki.upsert({ slug: "mt-moon-empty-link", title: "Mt Moon Empty", body: "See [[empty-page]]." });
    const tr = new TranscriptStore(notes.store);
    tr.append("sess-1", "user", "message", "quantum entanglement 隧道");
    tr.append("sess-2", "assistant", "message", "python in transcripts");

    for (const { text, options, results } of pyResults.queries) {
      const engine = new SearchEngine(notes.store, {
        k1: (options.k1 as number | undefined) ?? DEFAULT_K1,
        b: (options.b as number | undefined) ?? DEFAULT_B,
      });
      const tsResults = engine.query(text, {
        limit: (options.limit as number | undefined) ?? 10,
        includeTranscripts: (options.include_transcripts as boolean | undefined) ?? false,
        expandWiki: (options.expand_wiki as boolean | undefined) ?? true,
        maxTokens: (options.max_tokens as number | undefined) ?? 2000,
      });
      assertResultsClose(tsResults, results);
      for (const hit of tsResults) {
        assert.ok(estimateTokens(hit.snippet) <= ((options.max_tokens as number | undefined) ?? 2000));
      }
    }
  });

  it("produces identical results to Python when reading a Python-written store", (t) => {
    const python = resolvePython();
    const root = makeTempDir(t);

    const pyResults = runPython<{ results: SearchResult[] }>(
      python,
      root,
      [
        "import json, os",
        "from mem.store import MemStore",
        "from mem.notes import NoteStore",
        "from mem.wiki import WikiStore",
        "from mem.search import SearchEngine",
        "store = MemStore(os.environ['MEM_TEST_ROOT'])",
        "NoteStore(store).create('月见山 PokeCenter west entrance', 'sess-1', source_events=['sess-1:evt_000001'])",
        "wiki = WikiStore(store)",
        "wiki.upsert('mt-moon', '月见山', '月见山的宝可梦中心 [[pokecenter]]', source_events=['sess-1:evt_000002'])",
        "wiki.upsert('pokecenter', '宝可梦中心', '在西侧入口。', source_events=['sess-1:evt_000003'])",
        "print(json.dumps({'results': [r.to_dict() for r in SearchEngine(store).query('月见山')]}, ensure_ascii=False))",
      ].join("\n"),
    );

    const tsResults = new SearchEngine(new MemStore(root)).query("月见山");
    assertResultsClose(tsResults, pyResults.results);
  });

  it("matches Python unfiltered SearchEngine when stale notes exist and includeStale is true", (t) => {
    const python = resolvePython();
    const root = makeTempDir(t);

    const pyResults = runPython<{ results: SearchResult[] }>(
      python,
      root,
      [
        "import json, os",
        "from mem.store import MemStore",
        "from mem.notes import NoteStore",
        "from mem.wiki import WikiStore",
        "from mem.search import SearchEngine",
        "store = MemStore(os.environ['MEM_TEST_ROOT'])",
        "notes = NoteStore(store)",
        "notes.create('PokeCenter is on the west side of Mt. Moon', 'sess-1', status='stale', note_id='note-20261203-000201')",
        "notes.create('Mt. Moon verified trail advice', 'sess-1', status='verified', note_id='note-20261203-000202')",
        "wiki = WikiStore(store)",
        "wiki.upsert('mt-moon', 'Mt. Moon', 'PokeCenter is on the west side of Mt. Moon', source_notes=['note-20261203-000201'])",
        "print(json.dumps({'results': [r.to_dict() for r in SearchEngine(store).query('PokeCenter Mt. Moon west')]}, ensure_ascii=False))",
      ].join("\n"),
    );

    const engine = new SearchEngine(new MemStore(root));
    const tsWithStale = engine.query("PokeCenter Mt. Moon west", { includeStale: true });
    assertResultsClose(tsWithStale, pyResults.results);
    assert.ok(tsWithStale.some((r) => r.doc_id === "note:note-20261203-000201"));

    const tsDefault = engine.query("PokeCenter Mt. Moon west");
    assert.ok(tsDefault.every((r) => r.doc_id !== "note:note-20261203-000201"));
    assert.equal(tsDefault[0]?.doc_id, "wiki:mt-moon");
  });
});
