import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { DEFAULT_CONFIG } from "../../src/config.js";
import { BudgetExceededError, ContextManager } from "../../src/context.js";
import {
  ACTIVE_STATUSES,
  CONSOLIDATE_INSTRUCTIONS,
  ConsolidateResult,
  ConsolidateValidationError,
  GENERAL_SLUG,
  consolidateWiki,
  deterministicConsolidate,
  tagToSlug,
  type ConsolidatePayload,
} from "../../src/dream-consolidate.js";
import { ScriptedDreamer, type Dreamer, type StageHandler } from "../../src/llm/index.js";
import { NoteStore } from "../../src/notes.js";
import { MemStore } from "../../src/store.js";
import { TranscriptStore } from "../../src/transcripts.js";
import { WikiStore } from "../../src/wiki.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

function makeTempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "mem-dream-consolidate-test-"));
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

function scriptedConsolidate(handler: StageHandler): ScriptedDreamer {
  return new ScriptedDreamer({ handlers: { consolidate: handler } });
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
      ["-c", "import sys; assert sys.version_info >= (3, 11); import mem.dream_consolidate"],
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
  throw new Error("No Python >= 3.11 interpreter could import mem.dream_consolidate");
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

describe("tagToSlug", () => {
  it("sanitizes tags and falls back to general or index-topic", () => {
    assert.equal(tagToSlug("Mt. Moon"), "mt-moon");
    assert.equal(tagToSlug("hello_world"), "hello-world");
    assert.equal(tagToSlug("--Already-Slug--"), "already-slug");
    assert.equal(tagToSlug("index"), "index-topic");
    assert.equal(tagToSlug("123"), "123");
    assert.equal(tagToSlug(""), GENERAL_SLUG);
    assert.equal(tagToSlug("!!!"), GENERAL_SLUG);
    assert.equal(tagToSlug("路线"), GENERAL_SLUG);
    assert.equal(tagToSlug(null), GENERAL_SLUG);
    assert.equal(tagToSlug(42), GENERAL_SLUG);
  });
});

describe("ConsolidateResult and ConsolidateValidationError", () => {
  it("validates result invariants and returns a detached toDict()", () => {
    const result = new ConsolidateResult({
      checked: 2,
      pages_upserted: 1,
      notes_archived: 1,
      links_repaired: 0,
      slugs: ["route"],
      archived: ["note-1"],
      items: [{ op: "upsert_page", slug: "route" }],
    });
    const dict = result.toDict();
    assert.deepEqual(dict, {
      checked: 2,
      pages_upserted: 1,
      notes_archived: 1,
      links_repaired: 0,
      slugs: ["route"],
      archived: ["note-1"],
      items: [{ op: "upsert_page", slug: "route" }],
    });
    dict.slugs.push("mutated");
    dict.items[0].op = "mutated";
    assert.deepEqual(result.slugs, ["route"]);
    assert.equal(result.items[0].op, "upsert_page");

    assert.throws(
      () =>
        new ConsolidateResult({
          checked: 1,
          pages_upserted: 0,
          notes_archived: 2,
          links_repaired: 0,
        }),
      /cannot exceed checked/,
    );
    assert.throws(
      () =>
        new ConsolidateResult({
          checked: 1,
          pages_upserted: 1,
          notes_archived: 0,
          links_repaired: 0,
          slugs: [],
        }),
      /slugs length must equal pages_upserted/,
    );
    assert.throws(
      () =>
        new ConsolidateResult({
          checked: -1,
          pages_upserted: 0,
          notes_archived: 0,
          links_repaired: 0,
        }),
      /non-negative int/,
    );
  });

  it("formats structured validation errors", () => {
    const err = new ConsolidateValidationError([
      { index: 0, field: "slug", code: "invalid_slug", message: "bad slug" },
      { index: 1, field: "body", code: "dangling_link", message: "missing target" },
    ]);
    assert.equal(err.name, "ConsolidateValidationError");
    assert.match(err.message, /Consolidate validation failed \(2 error\(s\)\)/);
    assert.deepEqual(err.toDict(), {
      error: "consolidate_validation_failed",
      count: 2,
      errors: [
        { index: 0, field: "slug", code: "invalid_slug", message: "bad slug" },
        { index: 1, field: "body", code: "dangling_link", message: "missing target" },
      ],
    });
    assert.throws(() => new ConsolidateValidationError([]), /at least one error mapping/);
  });
});

describe("consolidateWiki payload", () => {
  it("sends only active notes with resolved events, existing wiki pages, and dangling links", async (t) => {
    const { store, transcripts, notes, wiki } = makeStores(makeTempDir(t));
    const evt = transcripts.append("sess-1", "assistant", "message", "West entrance confirmed");
    const verified = notes.create({
      body: "PokeCenter is west",
      sessionId: "sess-1",
      sourceEvents: [`sess-1:${evt.id}`],
      tags: ["route"],
      status: "verified",
    });
    const unverified = notes.create({ body: "Ledge blocks return", sessionId: "sess-1", tags: ["route"] });
    notes.create({ body: "Old east rumor", sessionId: "sess-1", status: "stale" });
    wiki.upsert({
      slug: "existing",
      title: "Existing",
      body: "# Existing\n\nPrior page.",
      sourceNotes: [verified.id],
    });

    let captured: ConsolidatePayload | undefined;
    const result = await consolidateWiki(
      store,
      scriptedConsolidate((payload) => {
        captured = payload as ConsolidatePayload;
        return { pages: [], archive_notes: [], link_repairs: [] };
      }),
    );

    assert.ok(captured);
    assert.deepEqual(result.toDict(), {
      checked: 2,
      pages_upserted: 0,
      notes_archived: 0,
      links_repaired: 0,
      slugs: [],
      archived: [],
      items: [],
    });
    assert.equal(captured.instructions, CONSOLIDATE_INSTRUCTIONS);
    assert.deepEqual(
      captured.notes.map((item) => item.id),
      [verified.id, unverified.id].sort(),
    );
    const byId = new Map(captured.notes.map((item) => [item.id, item]));
    const resolved = byId.get(verified.id)?.resolved_events[0];
    assert.equal(resolved?.content, "West entrance confirmed");
    assert.equal(resolved?.resolved, true);
    assert.deepEqual(
      captured.wiki_pages.map((page) => page.slug),
      ["existing"],
    );
    assert.deepEqual(captured.dangling_links, []);
  });

  it("rejects non-object dreamer responses and invalid dreamers", async (t) => {
    const { store, notes } = makeStores(makeTempDir(t));
    notes.create({ body: "Active note requiring consolidation", sessionId: "sess-1" });
    let badCalls = 0;
    const badDreamer = {
      async completeJson(): Promise<Record<string, unknown>> {
        badCalls += 1;
        return [] as unknown as Record<string, unknown>;
      },
    };
    await assert.rejects(consolidateWiki(store, badDreamer), ConsolidateValidationError);
    assert.equal(badCalls, 1);
    await assert.rejects(consolidateWiki(store, {} as unknown as Dreamer), /completeJson/);
  });

  it("skips completeJson on direct external calls when there are 0 active notes and 0 dangling links", async (t) => {
    const empty = makeStores(makeTempDir(t));
    let calls = 0;
    const external: Dreamer = {
      async completeJson() {
        calls += 1;
        return { pages: [], archive_notes: [], link_repairs: [] };
      },
    };

    const emptyResult = await consolidateWiki(empty.store, external);
    assert.deepEqual(emptyResult.toDict(), {
      checked: 0,
      pages_upserted: 0,
      notes_archived: 0,
      links_repaired: 0,
      slugs: [],
      archived: [],
      items: [],
    });
    assert.equal(calls, 0);

    const stale = makeStores(makeTempDir(t));
    const staleNote = stale.notes.create({
      body: "Archived note",
      sessionId: "sess-1",
      status: "stale",
    });
    stale.wiki.upsert({
      slug: "archived",
      title: "Archived",
      body: `Archived note (${staleNote.id}).`,
      sourceNotes: [staleNote.id],
    });
    const rebuildSpy = t.mock.method(WikiStore.prototype, "rebuildIndex");

    const staleResult = await consolidateWiki(stale.store, external);
    assert.equal(staleResult.checked, 0);
    assert.equal(staleResult.pages_upserted, 0);
    assert.equal(calls, 0);
    assert.equal(rebuildSpy.mock.callCount(), 0);
  });

  it("still calls external completeJson when there are 0 active notes but dangling links exist", async (t) => {
    const { store, wiki } = makeStores(makeTempDir(t));
    wiki.upsert({ slug: "guide", title: "Guide", body: "See [[missing]]." });
    let calls = 0;
    const external: Dreamer = {
      async completeJson(stage, payload) {
        calls += 1;
        assert.equal(stage, "consolidate");
        assert.deepEqual(payload.dangling_links, [{ source: "guide", target: "missing" }]);
        return {
          pages: [],
          archive_notes: [],
          link_repairs: [{ from: "missing", to: "guide" }],
        };
      },
    };

    const result = await consolidateWiki(store, external);

    assert.equal(calls, 1);
    assert.equal(result.checked, 0);
    assert.equal(result.links_repaired, 1);
    assert.equal(wiki.get("guide").body, "See [[guide]].");
    assert.deepEqual(wiki.danglingLinks(), []);
  });

  it("does not rebuild wiki/index.md when no pages are upserted", async (t) => {
    const { store, notes } = makeStores(makeTempDir(t));
    notes.create({ body: "Unchanged active note", sessionId: "sess-1" });
    const rebuildSpy = t.mock.method(WikiStore.prototype, "rebuildIndex");

    const result = await consolidateWiki(
      store,
      scriptedConsolidate(() => ({ pages: [], archive_notes: [], link_repairs: [] })),
    );

    assert.equal(result.pages_upserted, 0);
    assert.equal(rebuildSpy.mock.callCount(), 0);
  });
});

describe("deterministic wiki consolidation", () => {
  it("groups by primary tag, archives represented notes, and is a no-op on a second pass", async (t) => {
    const { store, transcripts, notes, wiki } = makeStores(makeTempDir(t));
    const evt1 = transcripts.append("sess-1", "assistant", "message", "Walking west");
    const evt2 = transcripts.append("sess-1", "tool", "tool_result", "Ledge blocked");

    const moon = notes.create({
      body: "PokeCenter is on the west side",
      sessionId: "sess-1",
      sourceEvents: [`sess-1:${evt1.id}`],
      tags: ["Mt. Moon"],
      status: "verified",
    });
    const untagged = notes.create({ body: "General observation", sessionId: "sess-1" });
    const symbolTag = notes.create({ body: "Symbol tagged note", sessionId: "sess-1", tags: ["!!!"] });
    const cjkTag = notes.create({ body: "中文标签笔记", sessionId: "sess-1", tags: ["路线"] });
    const reserved = notes.create({ body: "Index tag note", sessionId: "sess-1", tags: ["index"] });
    const routed = notes.create({
      body: "One-way ledge blocks return",
      sessionId: "sess-1",
      sourceEvents: [`sess-1:${evt2.id}`],
      tags: ["route"],
    });

    const result = await consolidateWiki(store, new ScriptedDreamer());

    assert.equal(result.checked, 6);
    assert.equal(result.pages_upserted, 4);
    assert.equal(result.notes_archived, 6);
    assert.deepEqual(result.slugs, ["general", "index-topic", "mt-moon", "route"]);
    assert.deepEqual(
      new Set(result.archived),
      new Set([moon.id, untagged.id, symbolTag.id, cjkTag.id, reserved.id, routed.id]),
    );
    assert.equal(result.items.length, 10);

    const moonPage = wiki.get("mt-moon");
    assert.equal(moonPage.title, "Mt Moon");
    assert.ok(moonPage.body.includes("PokeCenter is on the west side"));
    assert.ok(moonPage.body.includes(moon.id));
    assert.ok(moonPage.body.includes(`sess-1:${evt1.id}`));
    assert.deepEqual(moonPage.source_notes, [moon.id]);
    assert.deepEqual(moonPage.source_events, [`sess-1:${evt1.id}`]);

    const generalPage = wiki.get("general");
    assert.deepEqual(new Set(generalPage.source_notes), new Set([untagged.id, symbolTag.id, cjkTag.id]));
    assert.ok(generalPage.body.includes("中文标签笔记"));
    assert.deepEqual(wiki.get("index-topic").source_notes, [reserved.id]);
    assert.deepEqual(wiki.get("route").source_notes, [routed.id]);

    for (const noteId of result.archived) {
      assert.equal(notes.get(noteId).status, "stale");
    }
    assert.deepEqual(notes.list("verified"), []);
    assert.deepEqual(wiki.danglingLinks(), []);
    assert.ok(readFileSync(path.join(store.wikiDir, "index.md"), "utf8").includes("[[mt-moon|Mt Moon]]"));

    const second = await consolidateWiki(store, new ScriptedDreamer());
    assert.equal(second.checked, 0);
    assert.equal(second.pages_upserted, 0);
    assert.equal(second.notes_archived, 0);
  });

  it("links co-tagged and co-cited pages without linking unknown slugs", async (t) => {
    const { store, transcripts, notes, wiki } = makeStores(makeTempDir(t));
    const evt1 = transcripts.append("sess-1", "assistant", "message", "Shared evidence");
    const evt2 = transcripts.append("sess-1", "assistant", "message", "Other evidence");

    notes.create({
      body: "Route via west entrance",
      sessionId: "sess-1",
      sourceEvents: [`sess-1:${evt1.id}`],
      tags: ["route", "mt-moon", "missing-topic"],
    });
    notes.create({
      body: "Moon has one-way ledges",
      sessionId: "sess-1",
      sourceEvents: [`sess-1:${evt1.id}`, `sess-1:${evt2.id}`],
      tags: ["mt-moon"],
    });
    notes.create({
      body: "Potion heals 20 HP",
      sessionId: "sess-1",
      sourceEvents: [`sess-1:${evt1.id}`],
      tags: ["items"],
    });
    notes.create({ body: "Unrelated note", sessionId: "sess-1", tags: ["misc"] });

    await consolidateWiki(store, new ScriptedDreamer());

    const routeBody = wiki.get("route").body;
    const moonBody = wiki.get("mt-moon").body;
    const itemsBody = wiki.get("items").body;
    assert.ok(routeBody.includes("[[mt-moon]]"));
    assert.ok(routeBody.includes("[[items]]"));
    assert.ok(moonBody.includes("[[route]]"));
    assert.ok(moonBody.includes("[[items]]"));
    assert.ok(itemsBody.includes("[[mt-moon]]"));
    assert.ok(!wiki.get("misc").body.includes("Related:"));

    const allBodies = wiki
      .list()
      .map((page) => page.body)
      .join("\n");
    assert.ok(!allBodies.includes("missing-topic"));
    assert.deepEqual(wiki.danglingLinks(), []);
    assert.deepEqual(wiki.graph().edges, [
      { source: "items", target: "mt-moon" },
      { source: "items", target: "route" },
      { source: "mt-moon", target: "items" },
      { source: "mt-moon", target: "route" },
      { source: "route", target: "items" },
      { source: "route", target: "mt-moon" },
    ]);
  });

  it("merges new notes into an existing same-slug page preserving content and Related links", async (t) => {
    const { store, transcripts, notes, wiki } = makeStores(makeTempDir(t));
    const evt = transcripts.append("sess-1", "user", "feedback", "Verified west route");
    notes.create({
      body: "Earlier archived route tip",
      sessionId: "sess-1",
      sourceEvents: [`sess-1:${evt.id}`],
      status: "stale",
      noteId: "note-20260101-aaaaaa",
    });
    wiki.upsert({
      slug: "route",
      title: "Travel Routes",
      body: "# Travel Routes\n\nExisting manual guidance.\n\nRelated: [[items]]",
      sourceNotes: ["note-20260101-aaaaaa"],
      sourceEvents: [`sess-1:${evt.id}`],
    });
    const newNote = notes.create({
      body: "Mt. Moon PokeCenter is west",
      sessionId: "sess-1",
      sourceEvents: [`sess-1:${evt.id}`],
      tags: ["route", "items"],
      status: "verified",
    });
    notes.create({ body: "Bring potions", sessionId: "sess-1", tags: ["items"] });

    await consolidateWiki(store, new ScriptedDreamer());

    const page = wiki.get("route");
    assert.equal(page.title, "Travel Routes");
    assert.ok(page.body.includes("Existing manual guidance."));
    assert.ok(page.body.includes("Mt. Moon PokeCenter is west"));
    assert.deepEqual(page.source_notes, ["note-20260101-aaaaaa", newNote.id]);
    assert.deepEqual(page.source_events, [`sess-1:${evt.id}`]);
    assert.ok(page.body.includes("[[items]]"));
    assert.equal(page.body.split("Related:").length - 1, 1);
    assert.deepEqual(wiki.danglingLinks(), []);
  });

  it("returns empty proposals for an empty deterministic payload", () => {
    assert.deepEqual(deterministicConsolidate({}), {
      pages: [],
      archive_notes: [],
      link_repairs: [],
    });
  });
});

describe("consolidateWiki batch index rebuilds", () => {
  it("passes rebuildIndex: false to page upserts and rebuilds the index once after the loop", async (t) => {
    const { store, notes, wiki } = makeStores(makeTempDir(t));
    for (const tag of ["alpha", "beta", "gamma"]) {
      notes.create({ body: `Rule for ${tag}`, sessionId: "sess-1", tags: [tag], status: "verified" });
    }
    const upsertSpy = t.mock.method(WikiStore.prototype, "upsert");
    const rebuildSpy = t.mock.method(WikiStore.prototype, "rebuildIndex");

    const result = await consolidateWiki(store, new ScriptedDreamer());

    assert.equal(result.pages_upserted, 3);
    assert.equal(upsertSpy.mock.callCount(), 3);
    for (const call of upsertSpy.mock.calls) {
      assert.equal(call.arguments[0].rebuildIndex, false);
    }
    assert.equal(rebuildSpy.mock.callCount(), 1);

    const index = readFileSync(path.join(store.wikiDir, "index.md"), "utf8");
    assert.equal(index, wiki.rebuildIndex());
    assert.ok(index.includes("- [[alpha|Alpha]] — "));
    assert.ok(index.includes("- [[beta|Beta]] — "));
    assert.ok(index.includes("- [[gamma|Gamma]] — "));
  });

  it("rebuilds the batch index after upserts and before link repair", async (t) => {
    const { store, notes, wiki } = makeStores(makeTempDir(t));
    const note = notes.create({ body: "Alpha rule", sessionId: "sess-1", tags: ["alpha"] });
    wiki.upsert({ slug: "guide", title: "Guide", body: "# Guide\n\nSee [[old]]." });
    new ContextManager(store).write("# Memory Index\n\n- [[old]]\n");

    const order: string[] = [];
    const originalUpsert = WikiStore.prototype.upsert;
    const originalRebuild = WikiStore.prototype.rebuildIndex;
    const originalRepair = WikiStore.prototype.repairLinks;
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
    const repairSpy = t.mock.method(WikiStore.prototype, "repairLinks", function (
      this: WikiStore,
      ...args: Parameters<WikiStore["repairLinks"]>
    ) {
      order.push("repairLinks");
      return originalRepair.apply(this, args);
    });

    const result = await consolidateWiki(
      store,
      scriptedConsolidate(() => ({
        pages: [
          {
            slug: "alpha",
            title: "Alpha",
            body: `# Alpha\n\n${note.body} (${note.id})`,
            source_notes: [note.id],
            source_events: [],
          },
        ],
        archive_notes: [note.id],
        link_repairs: { old: "alpha" },
      })),
    );

    assert.equal(result.pages_upserted, 1);
    assert.equal(result.links_repaired, 2);
    assert.equal(upsertSpy.mock.callCount(), 1);
    assert.equal(upsertSpy.mock.calls[0].arguments[0].rebuildIndex, false);
    assert.equal(repairSpy.mock.callCount(), 1);
    assert.deepEqual(order, ["upsert", "rebuildIndex", "repairLinks", "rebuildIndex"]);
    assert.ok(wiki.get("guide").body.includes("[[alpha]]"));
    assert.ok(readFileSync(path.join(store.wikiDir, "index.md"), "utf8").includes("[[alpha|Alpha]]"));
  });
});

describe("consolidateWiki validation and atomicity", () => {
  it("allows archival when an LLM summary represents at least 60% of content terms", async (t) => {
    const { store, notes, wiki } = makeStores(makeTempDir(t));
    const note = notes.create({
      body: "Always verify the Mt. Moon PokeCenter west entrance before crossing the one-way ledge",
      sessionId: "sess-1",
      tags: ["route"],
      status: "verified",
    });

    const result = await consolidateWiki(
      store,
      scriptedConsolidate(() => ({
        pages: [
          {
            slug: "route",
            title: "Route",
            body: "# Route\n\nVerify Mt. Moon PokeCenter west entrance before crossing one-way ledge.",
            source_notes: [note.id],
            source_events: [],
          },
        ],
        archive_notes: [note.id],
        link_repairs: [],
      })),
    );
    assert.equal(result.notes_archived, 1);
    assert.equal(notes.get(note.id).status, "stale");
    assert.deepEqual(wiki.get("route").source_notes, [note.id]);
  });

  for (const [label, buildResponse] of [
    ["no-page", (id: string) => ({ pages: [], archive_notes: [id], link_repairs: [] })],
    [
      "uncited-page",
      (id: string) => ({
        pages: [{ slug: "route", title: "Route", body: "# Route\n\nSome summary.", source_notes: [], source_events: [] }],
        archive_notes: [id],
        link_repairs: [],
      }),
    ],
    [
      "unrepresented-content",
      (id: string) => ({
        pages: [
          {
            slug: "route",
            title: "Route",
            body: "# Route\n\nCompletely unrelated cooking recipe with pasta.",
            source_notes: [id],
            source_events: [],
          },
        ],
        archive_notes: [id],
        link_repairs: [],
      }),
    ],
  ] as const) {
    it(`rejects archival atomically when note is not represented (${label})`, async (t) => {
      const { store, notes, wiki } = makeStores(makeTempDir(t));
      const note = notes.create({
        body: "PokeCenter is on the west side of Mt. Moon",
        sessionId: "sess-1",
        tags: ["route"],
        status: "verified",
      });
      const before = snapshotTree(store);

      await assert.rejects(
        consolidateWiki(store, scriptedConsolidate(() => buildResponse(note.id))),
        (err: unknown) => {
          assert.ok(err instanceof ConsolidateValidationError);
          assert.ok(["unrepresented_note", "unrepresented_content"].includes(err.errors[0].code));
          assert.equal(err.toDict().error, "consolidate_validation_failed");
          return true;
        },
      );
      assert.equal(notes.get(note.id).status, "verified");
      assert.deepEqual(wiki.list(), []);
      assert.deepEqual(snapshotTree(store), before);
    });
  }

  const invalidPageCases: [string, Record<string, unknown>[], string][] = [
    ["uppercase-slug", [{ slug: "Bad_Slug", title: "Bad", body: "text" }], "invalid_slug"],
    ["reserved-index", [{ slug: "index", title: "Index", body: "text" }], "invalid_slug"],
    ["traversal-slug", [{ slug: "../escape", title: "Bad", body: "text" }], "invalid_slug"],
    ["multiline-title", [{ slug: "ok", title: "Multi\nline", body: "text" }], "invalid_title"],
    ["empty-body", [{ slug: "ok", title: "OK", body: "   " }], "invalid_body"],
    [
      "duplicate-slug",
      [
        { slug: "dup", title: "One", body: "a" },
        { slug: "dup", title: "Two", body: "b" },
      ],
      "duplicate_slug",
    ],
    [
      "unknown-note",
      [{ slug: "ok", title: "OK", body: "a", source_notes: ["note-missing"] }],
      "unknown_note",
    ],
    [
      "hallucinated-event",
      [{ slug: "ok", title: "OK", body: "a", source_events: ["sess-1:evt_999999"] }],
      "unknown_event",
    ],
    ["dangling-link", [{ slug: "ok", title: "OK", body: "See [[ghost]]" }], "dangling_link"],
  ];

  for (const [label, pages, code] of invalidPageCases) {
    it(`fails atomically on invalid proposed page (${label})`, async (t) => {
      const { store, notes, wiki } = makeStores(makeTempDir(t));
      const note = notes.create({
        body: "Valid active note",
        sessionId: "sess-1",
        tags: ["ok"],
        status: "verified",
      });
      const before = snapshotTree(store);
      const response = { pages, archive_notes: [note.id], link_repairs: [] };

      await assert.rejects(
        consolidateWiki(store, scriptedConsolidate(() => response)),
        (err: unknown) => {
          assert.ok(err instanceof ConsolidateValidationError);
          assert.ok(err.errors.some((e) => e.code === code));
          return true;
        },
      );
      assert.equal(notes.get(note.id).status, "verified");
      assert.deepEqual(wiki.list(), []);
      assert.deepEqual(snapshotTree(store), before);
    });
  }

  it("inherits provenance from an existing page without requiring duplicate event lookups", async (t) => {
    const { store, notes, wiki } = makeStores(makeTempDir(t));
    const note = notes.create({
      body: "Updated route detail",
      sessionId: "sess-1",
      sourceEvents: ["sess-1:evt_000001"],
      status: "stale",
      noteId: "note-20260101-bbbbbb",
    });
    wiki.upsert({
      slug: "route",
      title: "Route",
      body: "# Route\n\nEarlier archived route tip.",
      sourceNotes: [note.id],
      sourceEvents: ["sess-1:evt_000001"],
    });
    const fresh = notes.create({ body: "New route note", sessionId: "sess-1", tags: ["route"] });

    const result = await consolidateWiki(
      store,
      scriptedConsolidate(() => ({
        pages: [
          {
            slug: "route",
            title: "Route",
            body: `# Route\n\nUpdated route detail (${note.id}, sess-1:evt_000001).\n\n## ${fresh.id}\nNew route note\n\nSources: ${fresh.id}`,
            source_notes: [note.id, fresh.id],
            source_events: ["sess-1:evt_000001"],
          },
        ],
        archive_notes: [fresh.id],
      })),
    );
    assert.equal(result.pages_upserted, 1);
    assert.equal(result.notes_archived, 1);
    assert.equal(notes.get(fresh.id).status, "stale");
  });

  it("repairs wiki and MEMORY.md links preserving labels", async (t) => {
    const { store, transcripts, notes, wiki } = makeStores(makeTempDir(t));
    const evt = transcripts.append("sess-1", "assistant", "message", "West side route");
    wiki.upsert({ slug: "mt-moon", title: "Mt. Moon", body: "# Mt. Moon\n\nWest entrance." });
    wiki.upsert({
      slug: "guide",
      title: "Guide",
      body: "# Guide\n\nSee [[mt-moon-old|Moon Guide]] and [[mt-moon-old]].",
    });
    new ContextManager(store).write("# Memory Index\n\n- [[mt-moon-old]]\n");
    const note = notes.create({
      body: "West route",
      sessionId: "sess-1",
      sourceEvents: [`sess-1:${evt.id}`],
      tags: ["route"],
    });

    const result = await consolidateWiki(
      store,
      scriptedConsolidate(() => ({
        pages: [
          {
            slug: "route",
            title: "Route",
            body: `# Route\n\nWest route (${note.id}, sess-1:${evt.id}).`,
            source_notes: [note.id],
            source_events: [`sess-1:${evt.id}`],
          },
        ],
        archive_notes: [note.id],
        link_repairs: [{ from: "mt-moon-old", to: "mt-moon" }],
      })),
    );

    assert.equal(result.pages_upserted, 1);
    assert.equal(result.links_repaired, 3);
    assert.equal(result.notes_archived, 1);
    const guideBody = wiki.get("guide").body;
    assert.ok(guideBody.includes("[[mt-moon|Moon Guide]]"));
    assert.ok(guideBody.includes("[[mt-moon]]"));
    assert.ok(!guideBody.includes("mt-moon-old"));
    assert.equal(new ContextManager(store).load(), "# Memory Index\n\n- [[mt-moon]]\n");
    assert.deepEqual(wiki.danglingLinks(), []);
    assert.deepEqual(new ContextManager(store).brokenLinks(), []);
  });

  it("allows a proposed page link to be repaired within the same batch", async (t) => {
    const { store, notes, wiki } = makeStores(makeTempDir(t));
    const note = notes.create({ body: "Route detail", sessionId: "sess-1", tags: ["route"] });

    const result = await consolidateWiki(
      store,
      scriptedConsolidate(() => ({
        pages: [
          {
            slug: "route",
            title: "Route",
            body: `# Route\n\nRoute detail (${note.id}). See [[old-target]].`,
            source_notes: [note.id],
            source_events: [],
          },
          {
            slug: "new-target",
            title: "New Target",
            body: "# New Target\n\nDestination page.",
            source_notes: [],
            source_events: [],
          },
        ],
        archive_notes: [note.id],
        link_repairs: { "old-target": "new-target" },
      })),
    );
    assert.equal(result.links_repaired, 1);
    assert.ok(wiki.get("route").body.includes("[[new-target]]"));
    assert.deepEqual(wiki.danglingLinks(), []);
  });

  it("rejects link repair to a missing target without modifying the store", async (t) => {
    const { store, wiki } = makeStores(makeTempDir(t));
    wiki.upsert({ slug: "guide", title: "Guide", body: "# Guide\n\nSee [[missing]]." });
    const before = snapshotTree(store);

    await assert.rejects(
      consolidateWiki(
        store,
        scriptedConsolidate(() => ({
          pages: [],
          archive_notes: [],
          link_repairs: { missing: "also-missing" },
        })),
      ),
      (err: unknown) => {
        assert.ok(err instanceof ConsolidateValidationError);
        assert.equal(err.errors[0].code, "unknown_repair_target");
        return true;
      },
    );
    assert.deepEqual(snapshotTree(store), before);
  });

  it("pre-validates over-budget MEMORY.md link repairs before any upsert, leaving bytes unchanged", async (t) => {
    const { store, notes, wiki } = makeStores(makeTempDir(t));
    store.writeConfig({ ...DEFAULT_CONFIG, max_context_bytes: 120 });
    const note = notes.create({
      body: "Route detail",
      sessionId: "sess-1",
      tags: ["route"],
      status: "verified",
    });
    wiki.upsert({ slug: "guide", title: "Guide", body: "# Guide\n\nSee [[old]]." });
    new ContextManager(store).write("# Memory Index\n\n- [[old]]\n");
    const before = snapshotTree(store);

    const longSlug = `new-${"x".repeat(120)}`;
    await assert.rejects(
      consolidateWiki(
        store,
        scriptedConsolidate(() => ({
          pages: [
            {
              slug: "route",
              title: "Route",
              body: `# Route\n\n${note.body} (${note.id})`,
              source_notes: [note.id],
              source_events: [],
            },
            {
              slug: longSlug,
              title: "Destination",
              body: "# Destination\n\nRepaired target page.",
              source_notes: [],
              source_events: [],
            },
          ],
          archive_notes: [note.id],
          link_repairs: { old: longSlug },
        })),
      ),
      BudgetExceededError,
    );

    assert.equal(notes.get(note.id).status, "verified");
    assert.equal(wiki.get("guide").body, "# Guide\n\nSee [[old]].");
    assert.deepEqual(snapshotTree(store), before);
  });
});

describe("Python parity", () => {
  it("matches Python tag_to_slug and deterministic_consolidate across grouped and merged payloads", () => {
    const python = resolvePython();
    const tags = ["Mt. Moon", "hello_world", "--Already-Slug--", "index", "123", "", "!!!", "路线", null];
    const payloads = [
      {},
      {
        notes: [
          {
            id: "note-20261203-000001",
            body: "PokeCenter is west",
            tags: ["Mt. Moon"],
            source_events: ["s1:evt_000001"],
          },
          { id: "note-20261203-000002", body: "中文标签笔记", tags: ["路线"], source_events: [] },
          { id: "note-20261203-000003", body: "Index note", tags: ["index"], source_events: [] },
          {
            id: "note-20261203-000004",
            body: "Route via ledge",
            tags: ["route", "mt-moon"],
            source_events: ["s1:evt_000001", "s1:evt_000002"],
          },
        ],
        wiki_pages: [],
      },
      {
        notes: [
          {
            id: "note-20261203-000010",
            body: "Fresh route detail",
            tags: ["route", "items"],
            source_events: ["s1:evt_000002"],
          },
        ],
        wiki_pages: [
          {
            slug: "route",
            title: "Travel Routes",
            body: "# Travel Routes\n\nExisting guidance.\n\nRelated: [[items]]",
            source_notes: ["note-20260101-aaaaaa"],
            source_events: ["s1:evt_000001"],
          },
          {
            slug: "items",
            title: "Items",
            body: "# Items\n\nPotions.",
            source_notes: [],
            source_events: [],
          },
        ],
      },
    ];

    const script = [
      "import json, sys",
      "from mem.dream_consolidate import tag_to_slug, deterministic_consolidate",
      "data = json.load(sys.stdin)",
      "json.dump({'tags': [tag_to_slug(t) for t in data['tags']], 'results': [deterministic_consolidate(p) for p in data['payloads']]}, sys.stdout, ensure_ascii=False)",
    ].join("\n");
    const py = runPythonJson<{ tags: string[]; results: unknown[] }>(python, script, {
      tags,
      payloads,
    });
    assert.deepEqual(tags.map(tagToSlug), py.tags);
    assert.deepEqual(payloads.map(deterministicConsolidate), py.results);
  });

  it("matches Python consolidate_wiki results, archival, and validation error codes", async (t) => {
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
      "from mem.dream_consolidate import consolidate_wiki, ConsolidateValidationError",
      "store = MemStore(os.environ['MEM_TEST_ROOT'])",
      "transcripts = TranscriptStore(store)",
      "notes = NoteStore(store)",
      "wiki = WikiStore(store)",
      "evt = transcripts.append('sess-1', 'assistant', 'message', 'Walking west')",
      "moon = notes.create('PokeCenter is on the west side', 'sess-1', source_events=[f'sess-1:{evt.id}'], tags=['Mt. Moon'], status='verified', note_id='note-20261203-aaaa01')",
      "untagged = notes.create('General observation', 'sess-1', note_id='note-20261203-bbbb02')",
      "route = notes.create('One-way ledge blocks return', 'sess-1', tags=['route'], note_id='note-20261203-cccc03')",
      "dreamer = ScriptedDreamer()",
      "first = consolidate_wiki(store, dreamer).to_dict()",
      "second = consolidate_wiki(store, dreamer).to_dict()",
      "try:",
      "    consolidate_wiki(store, ScriptedDreamer({'consolidate': lambda p: {'pages': [{'slug': 'bad', 'title': 'Bad', 'body': 'See [[ghost]]', 'source_notes': [moon.id]}], 'archive_notes': [moon.id]}}))",
      "    errors = None",
      "except ConsolidateValidationError as exc:",
      "    errors = exc.to_dict()",
      "json.dump({'first': first, 'second': second, 'statuses': {n.id: n.status for n in notes.list()}, 'slugs': [p.slug for p in wiki.list()], 'errors': errors}, sys.stdout, ensure_ascii=False)",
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
    const evt = transcripts.append("sess-1", "assistant", "message", "Walking west");
    const moon = notes.create({
      body: "PokeCenter is on the west side",
      sessionId: "sess-1",
      sourceEvents: [`sess-1:${evt.id}`],
      tags: ["Mt. Moon"],
      status: "verified",
      noteId: "note-20261203-aaaa01",
    });
    notes.create({
      body: "General observation",
      sessionId: "sess-1",
      noteId: "note-20261203-bbbb02",
    });
    notes.create({
      body: "One-way ledge blocks return",
      sessionId: "sess-1",
      tags: ["route"],
      noteId: "note-20261203-cccc03",
    });
    const dreamer = new ScriptedDreamer();
    const first = (await consolidateWiki(store, dreamer)).toDict();
    const second = (await consolidateWiki(store, dreamer)).toDict();
    let errors: unknown = null;
    try {
      await consolidateWiki(
        store,
        scriptedConsolidate(() => ({
          pages: [
            {
              slug: "bad",
              title: "Bad",
              body: "See [[ghost]]",
              source_notes: [moon.id],
            },
          ],
          archive_notes: [moon.id],
        })),
      );
    } catch (err) {
      assert.ok(err instanceof ConsolidateValidationError);
      errors = {
        ...err.toDict(),
        errors: err.errors.map((e) => {
          const rest: Record<string, unknown> = { ...e };
          delete rest.message;
          return rest;
        }),
      };
    }
    const statuses = Object.fromEntries(notes.list().map((n) => [n.id, n.status]));
    const slugs = wiki.list().map((p) => p.slug);

    const rawPyErrors = pyOutcome.errors as { errors: Record<string, unknown>[] } | null;
    const normalizedPy = {
      ...pyOutcome,
      errors:
        rawPyErrors === null
          ? null
          : {
              ...rawPyErrors,
              errors: rawPyErrors.errors.map((e) => {
                const rest = { ...e };
                delete rest.message;
                return rest;
              }),
            },
    };
    assert.deepEqual({ first, second, statuses, slugs, errors }, normalizedPy);
    assert.deepEqual([...ACTIVE_STATUSES].sort(), ["unverified", "verified"]);
  });
});
