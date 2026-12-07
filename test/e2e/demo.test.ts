import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { SessionCapture } from "../../src/capture.js";
import { ContextManager, extractLinks } from "../../src/context.js";
import {
  runContinualLearningDemo,
  runDemo,
  runMtMoonDemo,
  MT_MOON_CORRECTED_NOTE,
} from "../../src/demo.js";
import { listDreamRuns, rollbackDream, runDream } from "../../src/dream.js";
import { ScriptedDreamer } from "../../src/llm/index.js";
import { NoteStore } from "../../src/notes.js";
import { SearchEngine } from "../../src/search.js";
import { MemStore } from "../../src/store.js";
import { TranscriptStore } from "../../src/transcripts.js";
import { summarizeBody, WikiStore } from "../../src/wiki.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

function makeTempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "mem-demo-e2e-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function resolvePython(): string {
  const candidates = [
    process.env.PYTHON,
    "python3",
    path.join(REPO_ROOT, ".venv", "bin", "python3"),
    "/opt/homebrew/bin/python3",
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    if (candidate.includes(path.sep) && !existsSyncSafe(candidate)) {
      continue;
    }
    const probe = spawnSync(
      candidate,
      ["-c", "import sys; assert sys.version_info >= (3, 11); import mem.demo"],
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
  throw new Error("No Python >= 3.11 interpreter could import mem.demo");
}

function existsSyncSafe(target: string): boolean {
  try {
    fs.accessSync(target);
    return true;
  } catch {
    return false;
  }
}

function runPython(python: string, script: string, args: string[] = []): string {
  const proc = spawnSync(python, ["-c", script, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, PYTHONPATH: path.join(REPO_ROOT, "python", "src") },
    encoding: "utf8",
    timeout: 120_000,
  });
  assert.equal(proc.status, 0, proc.stderr);
  return proc.stdout;
}

function captureStdout(): { text: () => string; restore: () => void } {
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  const spy = (chunk: unknown, ...args: unknown[]): boolean => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
    const callback = args.find((arg) => typeof arg === "function") as (() => void) | undefined;
    callback?.();
    return true;
  };
  process.stdout.write = spy as typeof process.stdout.write;
  return {
    text: () => chunks.join(""),
    restore: () => {
      process.stdout.write = original;
    },
  };
}

describe("Mt. Moon and continual-learning E2E demos", () => {
  it("runDemo('all') corrects Mt. Moon, lifts accuracy 25% -> 85% -> 100% within budget, and stays silent on stdout", async (t) => {
    const root = makeTempDir(t);
    const stdout = captureStdout();
    let result;
    try {
      result = await runDemo(root, "all");
    } finally {
      stdout.restore();
    }
    assert.equal(stdout.text(), "", "runDemo must not print to stdout so --json stays clean");
    assert.deepEqual(JSON.parse(JSON.stringify(result)), result);

    assert.equal(result.scenario, "all");
    assert.equal(result.passed, true);
    assert.match(result.summary, /25\.0% \(stateless\) to 100\.0%/);
    assert.match(result.summary, /327 distinct notes \(320 noisy\)/);
    assert.match(result.summary, /34\/200 lines and \d+\/25600 bytes/);

    const mtMoon = result.scenarios["mt-moon"];
    assert.ok(mtMoon);
    assert.equal(mtMoon.passed, true);
    assert.equal(mtMoon.scenario, "mt-moon");
    assert.equal(mtMoon.transcript_events, 7);
    assert.equal(mtMoon.ledge_hits, 3);
    assert.deepEqual(mtMoon.ledge_events, [
      "mt-moon-1:evt_000003",
      "mt-moon-1:evt_000004",
      "mt-moon-1:evt_000005",
    ]);
    assert.equal(mtMoon.audit.checked, 1);
    assert.equal(mtMoon.audit.corrected, 1);
    assert.equal(mtMoon.audit.new_status, "verified");
    assert.equal(mtMoon.audit.evidence_event, "mt-moon-1:evt_000006");
    assert.equal(mtMoon.note_after_audit, MT_MOON_CORRECTED_NOTE);
    assert.equal(mtMoon.memory_md.lines, 4);
    assert.equal(mtMoon.memory_md.bytes, 85);
    assert.equal(mtMoon.memory_md.within_budget, true);
    assert.equal(mtMoon.memory_md.contains_east_side, false);
    assert.equal(mtMoon.session2_context.contains_east_side, false);
    assert.equal(mtMoon.session2_context.contains_corrected_route, true);
    assert.equal(mtMoon.session2_context.surfaces_wiki_pointer, true);
    assert.deepEqual(mtMoon.session2_context.warnings, []);
    assert.equal(mtMoon.search_top_doc, "wiki:mt-moon");

    const cl = result.scenarios["continual-learning"];
    assert.ok(cl);
    assert.equal(cl.passed, true);
    assert.equal(cl.scenario, "continual-learning");
    assert.equal(cl.improved, true);
    assert.equal(cl.questions_per_session, 40);
    assert.equal(cl.rule_patterns, 8);
    assert.deepEqual(cl.sessions, ["cl-s1", "cl-s2", "cl-s3"]);
    assert.deepEqual(cl.baseline, { correct: 10, total: 40, accuracy: 0.25 });
    assert.deepEqual(
      cl.session_accuracies.map((item) => [item.correct, item.total, item.accuracy]),
      [
        [34, 40, 0.85],
        [40, 40, 1.0],
        [40, 40, 1.0],
      ],
    );
    assert.equal(cl.later_session_accuracy, 1.0);
    assert.equal(cl.accuracy_improvement, 0.75);
    assert.equal(cl.notes_total, 327);
    assert.equal(cl.noise_notes, 320);
    assert.equal(cl.distinct_note_bodies, 327);
    assert.equal(cl.rules_learned, 6);
    assert.deepEqual([...cl.rules_promoted_in_memory].sort(), [...cl.rules_searchable].sort());
    assert.equal(cl.dream_rounds.length, 3);
    assert.equal(cl.transcript_events, 699);
    assert.equal(cl.borges_warning, false);

    for (const round of cl.dream_rounds) {
      assert.equal(round.wiki_pages, 31);
      assert.equal(round.memory_lines, 34);
      assert.ok(round.memory_bytes <= 25600);
      assert.equal(round.within_budget, true);
    }

    const store = new MemStore(root);
    const notes = new NoteStore(store);
    const wiki = new WikiStore(store);
    const transcripts = new TranscriptStore(store);
    const context = new ContextManager(store);

    const allNotes = notes.list();
    assert.equal(allNotes.length, 327);
    assert.equal(new Set(allNotes.map((note) => note.body)).size, 327);

    const sessionStart = new SessionCapture(store).sessionStart();
    assert.deepEqual(sessionStart.warnings, []);
    assert.equal(sessionStart.budget.within_budget, true);
    const memoryMd = sessionStart.memory_md;
    assert.ok(context.measure(memoryMd).lines <= 200);
    assert.ok(context.measure(memoryMd).bytes <= 25600);
    assert.ok(memoryMd.includes("[[mt-moon]]"));
    assert.ok(memoryMd.includes(MT_MOON_CORRECTED_NOTE));
    assert.ok(!memoryMd.includes("east side"));

    for (const slug of cl.rules_promoted_in_memory) {
      const noteIds: string[] = cl.rule_note_ids[slug];
      assert.equal(noteIds.length, 1);
      const note = notes.get(noteIds[0]);
      assert.equal(note.status, "stale");
      assert.ok(note.use_count > 0);
      assert.ok(
        note.source_events.some((ref) => {
          const event = transcripts.getEvent(ref);
          return (event.session_id === "cl-s2" || event.session_id === "cl-s3") && event.kind === "feedback";
        }),
      );
      const page = wiki.get(slug);
      assert.ok(page.source_notes.includes(note.id));
      assert.equal(page.body.split(note.body).length - 1, 1);
      assert.ok(memoryMd.includes(`[[${slug}]]`));
      assert.ok(memoryMd.includes(`- [[${slug}]] — ${summarizeBody(page.body)}`));

      const hits = new SearchEngine(store).query(page.title, { limit: 5 });
      assert.ok(hits.some((hit) => hit.doc_id === `wiki:${slug}`));
      assert.ok(hits.every((hit) => hit.doc_id !== `note:${note.id}`));
    }

    for (const sessionId of [...cl.sessions, "mt-moon-1"]) {
      assert.equal(transcripts.verifyChain(sessionId), true);
    }
    const s1Feedback = transcripts
      .readSession("cl-s1")
      .filter((event) => event.kind === "feedback" && "correct" in event.metadata);
    assert.ok(s1Feedback.some((event) => event.metadata.correct === false));
    assert.ok(s1Feedback.some((event) => event.metadata.correct === true));

    const links = new Set(extractLinks(memoryMd));
    for (const slug of cl.rules_promoted_in_memory) {
      assert.ok(links.has(slug));
    }
    assert.deepEqual(context.brokenLinks(), []);
    assert.deepEqual(wiki.danglingLinks(), []);
    assert.equal(listDreamRuns(store).length, 4);
    assert.equal(result.store.sessions, 5);
    assert.equal(result.store.notes, 327);
    assert.deepEqual(result.store.notes_by_status, { stale: 327 });
    assert.equal(result.store.wiki_pages, 31);
    assert.equal(result.store.memory_md.within_budget, true);
  });

  it("supports single-scenario runDemo and rejects reused sessions and unknown scenarios", async (t) => {
    const root = makeTempDir(t);
    const result = await runDemo(root, "mt-moon");
    assert.equal(result.scenario, "mt-moon");
    assert.equal(result.passed, true);
    assert.deepEqual(Object.keys(result.scenarios), ["mt-moon"]);
    assert.equal(result.store.sessions, 2);
    assert.equal(result.store.notes, 1);

    await assert.rejects(runMtMoonDemo(root), /already exist/);
    await assert.rejects(runDemo(root, "not-a-scenario" as never), /Unknown demo scenario/);
  });

  it("runs standalone continual-learning with custom question counts and validates inputs", async (t) => {
    const root = makeTempDir(t);
    for (const bad of [0, -3, 2.5, Number.NaN, true]) {
      await assert.rejects(
        runContinualLearningDemo(root, bad as number),
        /questions must be a positive int/,
      );
    }

    const result = await runContinualLearningDemo(root, 16);
    assert.equal(result.passed, true);
    assert.equal(result.questions_per_session, 16);
    assert.equal(result.baseline.accuracy, 0.25);
    const accuracies = result.session_accuracies.map((item) => item.accuracy);
    assert.ok(accuracies[0] >= 0.25);
    assert.ok(accuracies[2] > accuracies[0]);
    assert.equal(accuracies[2], 1.0);
    assert.equal(result.notes_total, result.noise_notes + result.rules_learned);
    assert.equal(result.notes_total, 326);
    assert.equal(result.memory_md.within_budget, true);
    assert.equal(listDreamRuns(new MemStore(root)).length, 3);
  });
});

describe("Python parity for dream demos", () => {
  it("matches Python Mt. Moon metrics and round-trips dream + rollback across Python and TS stores", async (t) => {
    const python = resolvePython();
    const pyRoot = makeTempDir(t);
    const tsRoot = makeTempDir(t);

    const pyMetrics = JSON.parse(
      runPython(
        python,
        [
          "import json, sys",
          "from pathlib import Path",
          "from mem.demo import run_mt_moon_demo",
          "r = run_mt_moon_demo(Path(sys.argv[1]))",
          "print(json.dumps({k: r[k] for k in ('transcript_events', 'ledge_hits', 'ledge_events', 'note_before_dream', 'note_after_audit', 'audit', 'note_status_after_consolidation', 'wiki_slug', 'wiki_citations', 'memory_md', 'session2_context')}))",
        ].join("\n"),
        [pyRoot],
      ),
    ) as Record<string, unknown>;

    const tsResult = await runMtMoonDemo(tsRoot);
    const tsMetrics = {
      transcript_events: tsResult.transcript_events,
      ledge_hits: tsResult.ledge_hits,
      ledge_events: tsResult.ledge_events,
      note_before_dream: tsResult.note_before_dream,
      note_after_audit: tsResult.note_after_audit,
      audit: tsResult.audit,
      note_status_after_consolidation: tsResult.note_status_after_consolidation,
      wiki_slug: tsResult.wiki_slug,
      wiki_citations: tsResult.wiki_citations,
      memory_md: tsResult.memory_md,
      session2_context: tsResult.session2_context,
    };
    assert.deepEqual(tsMetrics, pyMetrics);
    assert.equal(tsResult.search_top_doc, "wiki:mt-moon");

    const pyStore = new MemStore(pyRoot);
    const memoryBeforePyDream = new ContextManager(pyStore).load(true);
    const pyDream = await runDream(pyStore, new ScriptedDreamer());
    assert.equal(pyDream.status, "completed");
    assert.equal(pyDream.counts.notes_corrected, 0);
    assert.ok(pyDream.after_memory_md.includes(tsResult.memory_md.wiki_pointer));
    assert.equal(new ContextManager(pyStore).measure(pyDream.after_memory_md).within_budget, true);
    assert.deepEqual(new ContextManager(pyStore).brokenLinks(), []);

    const rolledBack = await rollbackDream(pyStore, pyDream.run_id);
    assert.equal(rolledBack.status, "rolled_back");
    assert.equal(new ContextManager(pyStore).load(true), memoryBeforePyDream);

    const tsDream = await runDream(new MemStore(tsRoot), new ScriptedDreamer());
    const pyVerify = JSON.parse(
      runPython(
        python,
        [
          "import json, sys",
          "from pathlib import Path",
          "from mem.context import ContextManager",
          "from mem.dream import rollback_dream, run_dream",
          "from mem.llm import ScriptedDreamer",
          "from mem.store import MemStore",
          "from mem.transcripts import TranscriptStore",
          "store = MemStore(Path(sys.argv[1]))",
          "ts = TranscriptStore(store)",
          "chains = {s: ts.verify_chain(s) for s in ts.list_sessions()}",
          "run = run_dream(store, ScriptedDreamer())",
          "mem = ContextManager(store).load(strict=True)",
          "rolled = rollback_dream(store, sys.argv[2])",
          "print(json.dumps({'chains': chains, 'within_budget': ContextManager(store).measure(mem).within_budget, 'broken': ContextManager(store).broken_links(), 'rolled_back': rolled.status, 'restored_matches': mem == store.memory_path.read_text(encoding='utf-8')}))",
        ].join("\n"),
        [tsRoot, tsDream.run_id],
      ),
    ) as Record<string, unknown>;

    assert.deepEqual(pyVerify, {
      chains: { "mt-moon-1": true, "mt-moon-2": true },
      within_budget: true,
      broken: [],
      rolled_back: "rolled_back",
      restored_matches: true,
    });
  });
});
