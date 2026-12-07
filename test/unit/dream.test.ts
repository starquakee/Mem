import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { BudgetExceededError, ContextManager } from "../../src/context.js";
import {
  DEFAULT_DREAM_STALE_MS,
  DreamLockError,
  LOCK_FILENAME,
  listDreamRuns,
  rollbackDream,
  runDream,
} from "../../src/dream.js";
import { AuditValidationError } from "../../src/dream-audit.js";
import { ConsolidateValidationError } from "../../src/dream-consolidate.js";
import { DreamerError, ScriptedDreamer, type Dreamer } from "../../src/llm/index.js";
import { nowIso, parseDreamRun, type DreamRun } from "../../src/models.js";
import { NoteStore } from "../../src/notes.js";
import {
  LockError,
  MemStore,
  SnapshotNotFoundError,
  atomicWriteText,
  withFileLockAsync,
} from "../../src/store.js";
import { TranscriptStore } from "../../src/transcripts.js";
import { WikiStore } from "../../src/wiki.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const COMPILED_STORE_URL = new URL("../../src/store.js", import.meta.url).href;

type TreeEntry = ["dir", ""] | ["file", Buffer] | ["symlink", string];

function makeTempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "mem-dream-test-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function snapshotTree(root: string): Record<string, TreeEntry> {
  const entries: Record<string, TreeEntry> = {};
  const walk = (current: string): void => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const rel = path.relative(root, full).split(path.sep).join("/");
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        entries[rel] = ["symlink", fs.readlinkSync(full)];
      } else if (stat.isDirectory()) {
        entries[rel] = ["dir", ""];
        walk(full);
      } else {
        entries[rel] = ["file", fs.readFileSync(full)];
      }
    }
  };
  walk(root);
  return entries;
}

function mutableSnapshot(store: MemStore): Record<string, TreeEntry> {
  const entries: Record<string, TreeEntry> = {
    "MEMORY.md": ["file", fs.readFileSync(store.memoryPath)],
    notes: ["dir", ""],
    wiki: ["dir", ""],
  };
  for (const name of ["notes", "wiki"]) {
    const sub = snapshotTree(path.join(store.memDir, name));
    for (const [rel, value] of Object.entries(sub)) {
      entries[`${name}/${rel}`] = value;
    }
  }
  return entries;
}

function assertNoTempArtifacts(store: MemStore): void {
  const leftovers = fs
    .readdirSync(store.memDir)
    .filter((name) => name.startsWith(".dream-") || name.startsWith(".restore-"));
  assert.deepEqual(leftovers, []);
}

function seedStore(root: string): { store: MemStore; wrongId: string; ruleId: string } {
  const store = new MemStore(root);
  const transcripts = new TranscriptStore(store);
  const notes = new NoteStore(store);
  const wiki = new WikiStore(store);

  const e1 = transcripts.append("sess-1", "assistant", "message", "The PokeCenter is on the east side.");
  const e2 = transcripts.append("sess-1", "user", "feedback", "Correction: east side -> west side", {
    correction: {
      contains: "east side",
      replace_with: "west side",
      reason: "One-way ledge proves west exit",
    },
  });
  const e3 = transcripts.append("sess-2", "user", "message", "Always run migrations before deploys.");
  const wrong = notes.create({
    body: "The PokeCenter is on the east side.",
    sessionId: "sess-1",
    sourceEvents: [`sess-1:${e1.id}`],
    tags: ["pokemon"],
  });
  const rule = notes.create({
    body: "Always run migrations before deploys.",
    sessionId: "sess-2",
    sourceEvents: [`sess-2:${e3.id}`],
    tags: ["db"],
    status: "verified",
  });
  const guess = notes.create({ body: "Maybe Redis is enabled.", sessionId: "sess-2", tags: ["infra"] });
  wiki.upsert({
    slug: "old-page",
    title: "Old Page",
    body: "# Old Page\n\nLegacy body.",
    sourceNotes: [guess.id],
  });
  new ContextManager(store).write("# Memory Index\n\n- Legacy manual entry\n");
  assert.equal(e2.id, "evt_000002");
  return { store, wrongId: wrong.id, ruleId: rule.id };
}

function spawnChild(
  t: TestContext,
  source: string,
  args: string[],
): { child: ChildProcess; done: Promise<{ code: number | null; stdout: string; stderr: string }> } {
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
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
  return { child, done };
}

describe("runDream", () => {
  it("commits all three stages, snapshots mutable layers, and persists an identical report", async (t) => {
    const { store, wrongId, ruleId } = seedStore(makeTempDir(t));
    const beforeMutable = mutableSnapshot(store);
    const beforeTranscripts = snapshotTree(store.transcriptsDir);

    const run = await runDream(store, new ScriptedDreamer());

    assert.equal(run.status, "completed");
    assert.equal(run.snapshot_id, run.run_id);
    assert.ok(run.finished_at !== null && run.finished_at.endsWith("Z"));
    assert.deepEqual(
      run.stages.map((stage) => stage.name),
      ["audit", "consolidate", "curate"],
    );
    assert.ok(run.stages.every((stage) => stage.status === "completed"));
    assert.equal(run.before_memory_md, "# Memory Index\n\n- Legacy manual entry\n");
    assert.equal(run.after_memory_md, fs.readFileSync(store.memoryPath, "utf8"));
    assert.ok(!run.after_memory_md.includes("Legacy manual entry"));
    assert.ok(new ContextManager(store).measure(run.after_memory_md).within_budget);

    const snapDir = store.snapshotPath(run.run_id);
    assert.deepEqual(fs.readFileSync(path.join(snapDir, "MEMORY.md")), beforeMutable["MEMORY.md"][1]);
    for (const [key, value] of Object.entries(beforeMutable)) {
      if (key.startsWith("notes/") || key.startsWith("wiki/")) {
        assert.deepEqual(fs.readFileSync(path.join(snapDir, key)), value[1]);
      }
    }

    const reportPath = path.join(store.runsDir, `${run.run_id}.json`);
    const rawReport = fs.readFileSync(reportPath, "utf8");
    const canonical = `${JSON.stringify(JSON.parse(rawReport), null, 2)}\n`;
    assert.equal(rawReport.endsWith("\n"), true);
    assert.deepEqual(parseDreamRun(JSON.parse(rawReport)), run);
    assert.ok(canonical.length > 0);
    assert.equal(run.counts.notes_corrected, 1);
    assert.ok(run.counts.wiki_pages >= 2);
    assert.equal(run.counts.memory_lines, run.after_memory_md.trimEnd().split("\n").length);
    assert.deepEqual(Object.keys(run.bloat_check).sort(), [
      "borges_warning",
      "ratio",
      "source_chars",
      "wiki_chars",
    ]);

    const auditStage = run.stages[0];
    assert.equal(auditStage.corrected, 1);
    const correction = (auditStage.items as Record<string, unknown>[])[0];
    assert.equal(correction.note_id, wrongId);
    assert.equal(correction.new_status, "verified");
    assert.match(String(correction.new_body), /west side/);

    const wrong = new NoteStore(store).get(wrongId);
    assert.match(wrong.body, /west side/);
    assert.ok(!wrong.body.includes("east side"));
    assert.equal(wrong.status, "stale");
    assert.ok(wrong.source_events.includes("sess-1:evt_000002"));

    assert.equal(new NoteStore(store).get(ruleId).status, "stale");
    const pokemon = new WikiStore(store).get("pokemon");
    assert.match(pokemon.body, /west side/);
    assert.ok(!pokemon.body.includes("east side"));
    assert.ok(pokemon.source_notes.includes(wrongId));
    assert.ok(run.after_memory_md.includes("[[pokemon]]"));
    assert.ok(run.after_memory_md.includes("west side"));
    assert.ok(!run.after_memory_md.includes("east side"));
    assert.deepEqual(new WikiStore(store).danglingLinks(), []);

    assert.deepEqual(snapshotTree(store.transcriptsDir), beforeTranscripts);
    assert.ok(!fs.existsSync(path.join(store.memDir, LOCK_FILENAME)));
    assertNoTempArtifacts(store);
    assert.deepEqual(listDreamRuns(store), [run]);
  });

  it("promotes a verified rule when consolidation does not archive it", async (t) => {
    const store = new MemStore(makeTempDir(t));
    const event = new TranscriptStore(store).append("s1", "user", "feedback", "Migrations confirmed");
    const note = new NoteStore(store).create({
      body: "Always run migrations before deploys.",
      sessionId: "s1",
      sourceEvents: [`s1:${event.id}`],
      tags: ["db"],
      status: "verified",
    });
    const dreamer = new ScriptedDreamer({
      consolidate: () => ({ pages: [], archive_notes: [] }),
    });

    const run = await runDream(store, dreamer);

    assert.equal(new NoteStore(store).get(note.id).status, "verified");
    assert.ok(run.after_memory_md.includes("## Rules"));
    assert.ok(run.after_memory_md.includes("Always run migrations before deploys."));
    assert.ok(run.after_memory_md.includes(note.id));
    assert.ok(run.after_memory_md.includes(`s1:${event.id}`));
  });

  it("runs cleanly on an empty store", async (t) => {
    const store = new MemStore(makeTempDir(t));
    const run = await runDream(store, new ScriptedDreamer());
    assert.equal(run.status, "completed");
    assert.equal(run.before_memory_md, "# Memory Index\n");
    assert.equal(run.after_memory_md, "# Memory Index\n");
    assert.equal(run.counts.notes, 0);
    assert.equal(run.counts.wiki_pages, 0);
  });

  it("repairs an over-budget live MEMORY.md via staging", async (t) => {
    const store = new MemStore(makeTempDir(t));
    new NoteStore(store).create({ body: "Verified rule", sessionId: "s1", status: "verified", tags: ["rules"] });
    const oversized = `# Memory Index\n${Array.from({ length: 250 }, (_, i) => `- line ${i}\n`).join("")}`;
    atomicWriteText(store.memoryPath, oversized);

    const run = await runDream(store, new ScriptedDreamer());

    assert.equal(run.before_memory_md, oversized);
    assert.ok(new ContextManager(store).measure(run.after_memory_md).within_budget);
    assert.ok(run.after_memory_md.includes("[[rules]]"));
  });

  const failureCases: Array<{
    name: string;
    stage: string;
    response: Record<string, unknown>;
    error: new (...args: never[]) => Error;
  }> = [
    {
      name: "audit unknown note",
      stage: "audit",
      response: {
        corrections: [
          {
            note_id: "note-20990101-ffffff",
            new_body: "bogus",
            new_status: "verified",
            reason: "unknown note",
            evidence_event: "sess-1:evt_000001",
          },
        ],
      },
      error: AuditValidationError,
    },
    {
      name: "consolidate invalid slug",
      stage: "consolidate",
      response: {
        pages: [
          {
            slug: "Bad_Slug",
            title: "Bad",
            body: "invalid slug",
            source_notes: [],
            source_events: [],
          },
        ],
        archive_notes: [],
        link_repairs: [],
      },
      error: ConsolidateValidationError,
    },
    {
      name: "consolidate dangling link",
      stage: "consolidate",
      response: {
        pages: [
          {
            slug: "good-slug",
            title: "Good",
            body: "links to [[missing-target]]",
            source_notes: [],
            source_events: [],
          },
        ],
        archive_notes: [],
        link_repairs: [],
      },
      error: ConsolidateValidationError,
    },
    {
      name: "curate over-budget MEMORY.md",
      stage: "curate",
      response: { memory_md: `# Memory Index\n${"overflow\n".repeat(250)}`, promoted: [], demoted: [] },
      error: BudgetExceededError,
    },
    {
      name: "curate dangling link",
      stage: "curate",
      response: { memory_md: "# Memory Index\n- [[nonexistent]]\n", promoted: [], demoted: [] },
      error: DreamerError,
    },
  ];

  for (const { name, stage, response, error } of failureCases) {
    it(`leaves live .mem/ byte-identical when ${name} fails validation`, async (t) => {
      const { store } = seedStore(makeTempDir(t));
      const before = snapshotTree(store.memDir);
      const dreamer = new ScriptedDreamer({ [stage]: () => response });

      await assert.rejects(runDream(store, dreamer), error);

      assert.deepEqual(snapshotTree(store.memDir), before);
      assertNoTempArtifacts(store);
    });
  }

  it("leaves live .mem/ untouched when the dreamer backend throws", async (t) => {
    const { store } = seedStore(makeTempDir(t));
    const before = snapshotTree(store.memDir);
    const dreamer = new ScriptedDreamer({
      consolidate: () => {
        throw new DreamerError("provider timeout");
      },
    });

    await assert.rejects(runDream(store, dreamer), /provider timeout/);

    assert.deepEqual(snapshotTree(store.memDir), before);
    assertNoTempArtifacts(store);
  });

  it("restores live mutable layers when the commit swap fails midway", async (t) => {
    const { store } = seedStore(makeTempDir(t));
    const before = snapshotTree(store.memDir);
    const realRename = fs.renameSync;

    t.mock.method(fs, "renameSync", (src: fs.PathLike, dst: fs.PathLike) => {
      const srcPath = String(src);
      if (path.basename(path.dirname(srcPath)).startsWith(".dream-commit-") && path.basename(srcPath) === "wiki") {
        throw new Error("simulated commit swap failure");
      }
      realRename(src, dst);
    });

    await assert.rejects(runDream(store, new ScriptedDreamer()), /simulated commit swap failure/);

    assert.deepEqual(snapshotTree(store.memDir), before);
    assertNoTempArtifacts(store);
  });

  it("restores the snapshot and removes it when writing the run report fails", async (t) => {
    const { store } = seedStore(makeTempDir(t));
    const before = snapshotTree(store.memDir);
    const realWrite = MemStore.atomicWriteText;

    t.mock.method(MemStore, "atomicWriteText", (target: string, text: string) => {
      if (path.basename(path.dirname(target)) === "runs") {
        throw new Error("simulated report write failure");
      }
      realWrite(target, text);
    });

    await assert.rejects(runDream(store, new ScriptedDreamer()), /simulated report write failure/);

    assert.deepEqual(snapshotTree(store.memDir), before);
    assertNoTempArtifacts(store);
  });

  it("preserves transcripts appended to the live store while dreaming", async (t) => {
    const { store } = seedStore(makeTempDir(t));
    const transcripts = new TranscriptStore(store);
    const dreamer = new ScriptedDreamer({
      curate: (payload) => {
        transcripts.append("sess-live", "user", "message", "Arrived while dreaming");
        return { memory_md: payload.current_memory_md, promoted: [], demoted: [] };
      },
    });

    const run = await runDream(store, dreamer);

    assert.equal(run.status, "completed");
    const liveEvents = transcripts.readSession("sess-live");
    assert.deepEqual(
      liveEvents.map((event) => event.content),
      ["Arrived while dreaming"],
    );
  });
});

describe("runDream external LLM hardening", () => {
  it("skips no-op audit and consolidate stages for external dreamers with zero completeJson calls", async (t) => {
    const emptyStore = new MemStore(makeTempDir(t));
    const emptyStages: string[] = [];
    const emptyRun = await runDream(emptyStore, {
      async completeJson(stage, payload) {
        emptyStages.push(stage);
        return { memory_md: payload.current_memory_md, promoted: [], demoted: [] };
      },
    });
    assert.equal(emptyRun.status, "completed");
    assert.deepEqual(emptyStages, ["curate"]);
    assert.equal(emptyRun.stages[0].name, "audit");
    assert.equal(emptyRun.stages[0].checked, 0);
    assert.equal(emptyRun.stages[0].corrected, 0);
    assert.deepEqual(emptyRun.stages[0].items, []);
    assert.equal(emptyRun.stages[1].name, "consolidate");
    assert.equal(emptyRun.stages[1].checked, 0);
    assert.equal(emptyRun.stages[1].pages_upserted, 0);
    assert.deepEqual(emptyRun.stages[1].items, []);

    const staleStore = new MemStore(makeTempDir(t));
    const staleNote = new NoteStore(staleStore).create({
      body: "Old fact",
      sessionId: "s1",
      status: "stale",
    });
    new WikiStore(staleStore).upsert({
      slug: "old-fact",
      title: "Old Fact",
      body: `Old fact (${staleNote.id}).`,
      sourceNotes: [staleNote.id],
    });
    const staleStages: string[] = [];
    await runDream(staleStore, {
      async completeJson(stage, payload) {
        staleStages.push(stage);
        return { memory_md: payload.current_memory_md, promoted: [], demoted: [] };
      },
    });
    assert.deepEqual(staleStages, ["curate"]);

    const danglingStore = new MemStore(makeTempDir(t));
    new WikiStore(danglingStore).upsert({
      slug: "guide",
      title: "Guide",
      body: "See [[missing]].",
    });
    const danglingStages: string[] = [];
    const danglingRun = await runDream(danglingStore, {
      async completeJson(stage, payload) {
        danglingStages.push(stage);
        if (stage === "consolidate") {
          assert.deepEqual(payload.dangling_links, [{ source: "guide", target: "missing" }]);
          return {
            pages: [
              {
                slug: "missing",
                title: "Missing",
                body: "Now exists.",
                source_notes: [],
                source_events: [],
              },
            ],
            archive_notes: [],
            link_repairs: [],
          };
        }
        return { memory_md: payload.current_memory_md, promoted: [], demoted: [] };
      },
    });
    assert.deepEqual(danglingStages, ["consolidate", "curate"]);
    assert.equal(danglingRun.stages[0].checked, 0);
    assert.equal(danglingRun.stages[1].pages_upserted, 1);
    assert.equal(new WikiStore(danglingStore).get("missing").body, "Now exists.");
    assert.deepEqual(new WikiStore(danglingStore).danglingLinks(), []);
  });

  it("retries audit validation failure once with previous_errors and applies attempt 2 once", async (t) => {
    const { store, wrongId } = seedStore(makeTempDir(t));
    const stages: string[] = [];
    let auditAttempts = 0;
    const dreamer: Dreamer = {
      async completeJson(stage, payload) {
        stages.push(stage);
        if (stage === "audit") {
          auditAttempts += 1;
          if (auditAttempts === 1) {
            assert.equal(payload.previous_errors, undefined);
            return {
              corrections: [
                {
                  note_id: "note-20990101-ffffff",
                  new_body: "wrong",
                  new_status: "verified",
                  reason: "bad ref",
                  evidence_event: "sess-1:evt_000001",
                },
              ],
            };
          }
          const previous = payload.previous_errors as Record<string, unknown>[];
          assert.ok(Array.isArray(previous));
          assert.equal(previous.length, 1);
          assert.equal(previous[0].code, "unknown_note");
          assert.match(String(previous[0].message), /note-20990101-ffffff/);
          return {
            corrections: [
              {
                note_id: wrongId,
                new_body: "The PokeCenter is on the west side.",
                new_status: "verified",
                reason: "Repaired from transcript",
                evidence_event: "sess-1:evt_000002",
              },
            ],
          };
        }
        if (stage === "consolidate") {
          return { pages: [], archive_notes: [], link_repairs: [] };
        }
        return { memory_md: payload.current_memory_md, promoted: [], demoted: [] };
      },
    };

    const run = await runDream(store, dreamer);

    assert.equal(run.status, "completed");
    assert.deepEqual(stages, ["audit", "audit", "consolidate", "curate"]);
    assert.equal(run.counts.notes_corrected, 1);
    assert.equal(run.stages[0].checked, 3);
    assert.equal(run.stages[0].corrected, 1);
    const corrected = new NoteStore(store).get(wrongId);
    assert.equal(corrected.body, "The PokeCenter is on the west side.");
    assert.deepEqual(corrected.source_events, ["sess-1:evt_000001", "sess-1:evt_000002"]);
  });

  it("retries consolidate dangling-link validation failure once with previous_errors", async (t) => {
    const { store, wrongId } = seedStore(makeTempDir(t));
    let consolidateAttempts = 0;
    const run = await runDream(store, {
      async completeJson(stage, payload) {
        if (stage === "audit") {
          return { corrections: [] };
        }
        if (stage === "consolidate") {
          consolidateAttempts += 1;
          if (consolidateAttempts === 1) {
            return {
              pages: [
                {
                  slug: "pokemon",
                  title: "Pokemon",
                  body: `The PokeCenter is on the west side (${wrongId}). See [[missing-target]].`,
                  source_notes: [wrongId],
                  source_events: [],
                },
              ],
              archive_notes: [],
              link_repairs: [],
            };
          }
          const previous = payload.previous_errors as Record<string, unknown>[];
          assert.ok(Array.isArray(previous));
          assert.equal(previous[0].code, "dangling_link");
          assert.equal(previous[0].target, "missing-target");
          return {
            pages: [
              {
                slug: "pokemon",
                title: "Pokemon",
                body: `The PokeCenter is on the west side (${wrongId}).`,
                source_notes: [wrongId],
                source_events: [],
              },
            ],
            archive_notes: [],
            link_repairs: [],
          };
        }
        return { memory_md: payload.current_memory_md, promoted: [], demoted: [] };
      },
    });

    assert.equal(run.status, "completed");
    assert.equal(consolidateAttempts, 2);
    assert.equal(run.stages[1].pages_upserted, 1);
    assert.equal(new WikiStore(store).list().filter((page) => page.slug === "pokemon").length, 1);
    assert.deepEqual(new WikiStore(store).danglingLinks(), []);
  });

  it("retries curate budget failure once with previous_errors", async (t) => {
    const { store, ruleId } = seedStore(makeTempDir(t));
    let curateAttempts = 0;
    const run = await runDream(store, {
      async completeJson(stage, payload) {
        if (stage === "audit") {
          return { corrections: [] };
        }
        if (stage === "consolidate") {
          return { pages: [], archive_notes: [], link_repairs: [] };
        }
        curateAttempts += 1;
        if (curateAttempts === 1) {
          assert.equal(payload.previous_errors, undefined);
          return {
            memory_md: `# Memory Index\n${"overflow\n".repeat(250)}`,
            promoted: [],
            demoted: [],
          };
        }
        const previous = payload.previous_errors as Record<string, unknown>[];
        assert.ok(Array.isArray(previous));
        assert.equal(previous[0].code, "budget_exceeded");
        assert.match(String(previous[0].message), /over budget/);
        return {
          memory_md: `# Memory Index\n\n- Always run migrations before deploys. (${ruleId})\n`,
          promoted: [ruleId],
          demoted: [],
        };
      },
    });

    assert.equal(run.status, "completed");
    assert.equal(curateAttempts, 2);
    assert.ok(run.after_memory_md.includes("Always run migrations before deploys."));
    assert.deepEqual(new ContextManager(store).brokenLinks(), []);
  });

  it("retries curate dangling-link failure on the first response with previous_errors", async (t) => {
    const { store } = seedStore(makeTempDir(t));
    let curateAttempts = 0;
    await runDream(store, {
      async completeJson(stage, payload) {
        if (stage === "audit") {
          return { corrections: [] };
        }
        if (stage === "consolidate") {
          return { pages: [], archive_notes: [], link_repairs: [] };
        }
        curateAttempts += 1;
        if (curateAttempts === 1) {
          return { memory_md: "# Memory Index\n- [[nonexistent]]\n", promoted: [], demoted: [] };
        }
        const previous = payload.previous_errors as Record<string, unknown>[];
        assert.equal(previous[0].code, "stage_validation_failed");
        assert.match(String(previous[0].message), /dangling wiki links: nonexistent/);
        return { memory_md: "# Memory Index\n", promoted: [], demoted: [] };
      },
    });
    assert.equal(curateAttempts, 2);
    assert.equal(new ContextManager(store).load(), "# Memory Index\n");
  });

  it("does not retry when completeJson throws a transport/provider DreamerError", async (t) => {
    const { store } = seedStore(makeTempDir(t));
    const before = snapshotTree(store.memDir);
    let auditCalls = 0;
    await assert.rejects(
      runDream(store, {
        async completeJson() {
          auditCalls += 1;
          throw new DreamerError("OpenAI-compatible HTTP 401: invalid api key");
        },
      }),
      /HTTP 401/,
    );
    assert.equal(auditCalls, 1);
    assert.deepEqual(snapshotTree(store.memDir), before);
    assertNoTempArtifacts(store);
    assert.deepEqual(listDreamRuns(store), []);

    const stages: string[] = [];
    await assert.rejects(
      runDream(store, {
        async completeJson(stage) {
          stages.push(stage);
          if (stage === "audit") {
            return { corrections: [] };
          }
          if (stage === "consolidate") {
            return { pages: [], archive_notes: [], link_repairs: [] };
          }
          throw new DreamerError('CLI "kimi" timed out after 300s');
        },
      }),
      /timed out/,
    );
    assert.deepEqual(stages, ["audit", "consolidate", "curate"]);
    assert.deepEqual(snapshotTree(store.memDir), before);
    assertNoTempArtifacts(store);
  });

  it("aborts cleanly leaving live .mem/ untouched when attempt 2 also fails validation", async (t) => {
    const { store } = seedStore(makeTempDir(t));
    const before = snapshotTree(store.memDir);
    const stages: string[] = [];

    await assert.rejects(
      runDream(store, {
        async completeJson(stage, payload) {
          stages.push(stage);
          if (stage === "audit") {
            return { corrections: [] };
          }
          if (stage === "consolidate") {
            if (stages.filter((name) => name === "consolidate").length === 1) {
              return {
                pages: [{ slug: "Bad_Slug", title: "Bad", body: "bad" }],
                archive_notes: [],
                link_repairs: [],
              };
            }
            const previous = payload.previous_errors as Record<string, unknown>[];
            assert.equal(previous[0].code, "invalid_slug");
            return {
              pages: [{ slug: "good", title: "Good", body: "See [[still-missing]]" }],
              archive_notes: [],
              link_repairs: [],
            };
          }
          return { memory_md: payload.current_memory_md, promoted: [], demoted: [] };
        },
      }),
      (err: unknown) => {
        assert.ok(err instanceof ConsolidateValidationError);
        assert.equal(err.errors[0].code, "dangling_link");
        return true;
      },
    );

    assert.deepEqual(stages, ["audit", "consolidate", "consolidate"]);
    assert.deepEqual(snapshotTree(store.memDir), before);
    assertNoTempArtifacts(store);
    assert.deepEqual(listDreamRuns(store), []);
    assert.deepEqual(fs.readdirSync(store.snapshotsDir), []);
  });

  it("does not retry ScriptedDreamer handlers on validation failure", async (t) => {
    const { store } = seedStore(makeTempDir(t));
    let calls = 0;
    const dreamer = new ScriptedDreamer({
      audit: () => {
        calls += 1;
        return {
          corrections: [
            {
              note_id: "note-missing",
              new_body: "x",
              new_status: "verified",
              reason: "r",
              evidence_event: "sess-1:evt_000001",
            },
          ],
        };
      },
    });

    await assert.rejects(runDream(store, dreamer), AuditValidationError);
    assert.equal(calls, 1);
  });
});

describe("rollbackDream and listDreamRuns", () => {
  it("restores exact mutable state, keeps post-dream transcripts, updates report, and rejects double rollback", async (t) => {
    const { store, wrongId } = seedStore(makeTempDir(t));
    const beforeMutable = mutableSnapshot(store);
    const run = await runDream(store, new ScriptedDreamer());
    assert.notDeepEqual(mutableSnapshot(store), beforeMutable);

    const note = new NoteStore(store).create({ body: "Post-dream note", sessionId: "sess-3" });
    new WikiStore(store).upsert({ slug: "post-dream", title: "Post Dream", body: "created after dream" });
    const postEvent = new TranscriptStore(store).append("sess-3", "user", "message", "keep me");

    const rolledBack = await rollbackDream(store, run.run_id);

    assert.equal(rolledBack.status, "rolled_back");
    assert.ok(rolledBack.rolled_back_at !== null);
    assert.equal(rolledBack.actions[rolledBack.actions.length - 1].op, "rollback");
    assert.deepEqual(mutableSnapshot(store), beforeMutable);
    assert.equal(new NoteStore(store).get(wrongId).body, "The PokeCenter is on the east side.");
    assert.throws(() => new NoteStore(store).get(note.id));
    assert.throws(() => new WikiStore(store).get("post-dream"));
    assert.equal(new TranscriptStore(store).getEvent(`sess-3:${postEvent.id}`).content, "keep me");

    const persisted = parseDreamRun(
      JSON.parse(fs.readFileSync(path.join(store.runsDir, `${run.run_id}.json`), "utf8")),
    );
    assert.deepEqual(persisted, rolledBack);
    assert.deepEqual(listDreamRuns(store), [rolledBack]);

    await assert.rejects(rollbackDream(store, run.run_id), /already been rolled back/);
    assert.deepEqual(mutableSnapshot(store), beforeMutable);
  });

  it("creates a rolled_back report when restoring an unreported snapshot", async (t) => {
    const store = new MemStore(makeTempDir(t));
    new NoteStore(store).create({ body: "Before snapshot", sessionId: "s1" });
    store.createSnapshot("run-manual");
    new NoteStore(store).create({ body: "After snapshot", sessionId: "s1" });

    const rolledBack = await rollbackDream(store, "run-manual");

    assert.equal(rolledBack.status, "rolled_back");
    assert.equal(rolledBack.run_id, "run-manual");
    assert.equal(rolledBack.snapshot_id, "run-manual");
    assert.equal(new NoteStore(store).list().length, 1);
    assert.deepEqual(listDreamRuns(store), [rolledBack]);
  });

  it("rejects missing snapshots and unsafe run IDs", async (t) => {
    const store = new MemStore(makeTempDir(t));
    await assert.rejects(rollbackDream(store, "run-20990101-000000"), SnapshotNotFoundError);
    for (const bad of ["", "..", "../escape", "a/b"]) {
      await assert.rejects(rollbackDream(store, bad), /run_id/);
    }
    await assert.rejects(rollbackDream("not-a-store" as unknown as MemStore, "run-x"), /MemStore/);
  });

  it("orders reports chronologically by (started_at, run_id), skips symlinks, and rejects corrupt JSON", async (t) => {
    const store = new MemStore(makeTempDir(t));
    const reports: DreamRun[] = [
      parseDreamRun({ run_id: "run-b", started_at: "2026-12-03T10:00:00.000000Z" }),
      parseDreamRun({ run_id: "run-c", started_at: "2026-12-03T10:00:00.000000Z" }),
      parseDreamRun({ run_id: "run-a", started_at: "2026-12-03T09:00:00.000000Z" }),
    ];
    for (const run of reports) {
      fs.writeFileSync(path.join(store.runsDir, `${run.run_id}.json`), JSON.stringify(run), "utf8");
    }
    fs.writeFileSync(path.join(store.runsDir, "ignored.txt"), "not json", "utf8");
    if (process.platform !== "win32") {
      fs.symlinkSync(
        path.join(store.runsDir, "run-a.json"),
        path.join(store.runsDir, "run-link.json"),
      );
    }

    assert.deepEqual(
      listDreamRuns(store).map((run) => run.run_id),
      ["run-a", "run-b", "run-c"],
    );

    fs.writeFileSync(path.join(store.runsDir, "run-corrupt.json"), "{broken", "utf8");
    assert.throws(() => listDreamRuns(store), /Corrupt dream run report/);
  });
});

describe(".dream.lock contention", () => {
  it("blocks runDream and rollbackDream when a foreign lockfile exists without removing it", async (t) => {
    const { store } = seedStore(makeTempDir(t));
    const run = await runDream(store, new ScriptedDreamer());
    const before = snapshotTree(store.memDir);

    const lockPath = path.join(store.memDir, LOCK_FILENAME);
    fs.writeFileSync(lockPath, "99999\n", "utf8");
    try {
      await assert.rejects(runDream(store, new ScriptedDreamer()), (err: unknown) => {
        assert.ok(err instanceof DreamLockError);
        assert.ok(err instanceof LockError);
        assert.match(err.message, /lockfile/);
        return true;
      });
      await assert.rejects(rollbackDream(store, run.run_id), DreamLockError);
      assert.equal(fs.readFileSync(lockPath, "utf8"), "99999\n");
    } finally {
      fs.unlinkSync(lockPath);
    }

    assert.deepEqual(snapshotTree(store.memDir), before);
  });

  it("rejects a concurrent in-process dream immediately without deadlocking the event loop", async (t) => {
    const store = new MemStore(makeTempDir(t));
    new NoteStore(store).create({ body: "Threaded rule", sessionId: "s1", status: "verified", tags: ["threads"] });
    let entered = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const first = runDream(
      store,
      new ScriptedDreamer({
        audit: async () => {
          entered = true;
          await gate;
          return { corrections: [] };
        },
      }),
    );

    while (!entered) {
      await sleep(2);
    }
    const lockPath = path.join(store.memDir, LOCK_FILENAME);
    assert.ok(fs.statSync(lockPath).isFile());
    await assert.rejects(runDream(store, new ScriptedDreamer()), DreamLockError);
    await assert.rejects(rollbackDream(store, "run-any"), DreamLockError);

    release();
    const completed = await first;
    assert.equal(completed.status, "completed");
    assert.ok(!fs.existsSync(lockPath));
    assert.equal(listDreamRuns(store).length, 1);
  });

  it("waits for an async holder when timeoutMs is set and serializes concurrent dreams", async (t) => {
    const store = new MemStore(makeTempDir(t));
    const lockPath = path.join(store.memDir, LOCK_FILENAME);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = false;
    const holder = withFileLockAsync(lockPath, async () => {
      entered = true;
      await gate;
    });
    while (!entered) {
      await sleep(2);
    }

    const pending = runDream(store, new ScriptedDreamer(), { timeoutMs: 2_000 });
    await sleep(30);
    release();
    await holder;
    const run = await pending;
    assert.equal(run.status, "completed");
    assert.ok(!fs.existsSync(lockPath));
  });

  it("rejects while a child process holds the lock and reclaims it after the child dies", async (t) => {
    const { store } = seedStore(makeTempDir(t));
    const lockPath = path.join(store.memDir, LOCK_FILENAME);
    const holderSource = `
import { withFileLockAsync } from ${JSON.stringify(COMPILED_STORE_URL)};
await withFileLockAsync(process.argv[1], async () => {
  console.log("locked");
  await new Promise((resolve) => setTimeout(resolve, 5000));
});
`;
    const { child, done } = spawnChild(t, holderSource, [lockPath]);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("child did not acquire lock")), 5_000);
      child.stdout?.on("data", (chunk: Buffer) => {
        if (chunk.toString("utf8").includes("locked")) {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    await assert.rejects(runDream(store, new ScriptedDreamer()), DreamLockError);

    child.kill("SIGKILL");
    await done;
    const run = await runDream(store, new ScriptedDreamer());
    assert.equal(run.status, "completed");
    assert.ok(!fs.existsSync(lockPath));
  });

  it("honors the long-dream default staleMs instead of reclaiming 60s-old live locks", async (t) => {
    const store = new MemStore(makeTempDir(t));
    const lockPath = path.join(store.memDir, LOCK_FILENAME);
    fs.writeFileSync(lockPath, `${JSON.stringify({ pid: process.pid, created_at: nowIso() })}\n`, "utf8");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, old, old);

    await assert.rejects(runDream(store, new ScriptedDreamer()), DreamLockError);
    assert.ok(fs.existsSync(lockPath));

    const ancient = new Date(Date.now() - DEFAULT_DREAM_STALE_MS - 5_000);
    fs.writeFileSync(
      lockPath,
      `${JSON.stringify({ pid: process.pid, created_at: ancient.toISOString() })}\n`,
      "utf8",
    );
    fs.utimesSync(lockPath, ancient, ancient);
    const run = await runDream(store, new ScriptedDreamer());
    assert.equal(run.status, "completed");
    assert.ok(!fs.existsSync(lockPath));
  });
});
