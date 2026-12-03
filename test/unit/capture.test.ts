import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, type TestContext } from "node:test";

import { SessionCapture } from "../../src/capture.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { ContextManager, type BudgetUsage } from "../../src/context.js";
import { estimateTokens, type MemoryNote, type TranscriptEvent } from "../../src/models.js";
import { NoteStore } from "../../src/notes.js";
import { GUIDED_PROMPT, MINIMAL_PROMPT, getPromptProfile } from "../../src/prompts.js";
import { DEFAULT_MEMORY_MD, MemStore, atomicWriteText } from "../../src/store.js";
import { TranscriptStore } from "../../src/transcripts.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

function makeTempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "mem-capture-test-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeCapture(root: string): SessionCapture {
  return new SessionCapture(new MemStore(root));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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
      ["-c", "import sys; assert sys.version_info >= (3, 11); import mem.capture, mem.prompts"],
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
  throw new Error("No Python >= 3.11 interpreter could import mem.capture");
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

describe("getPromptProfile", () => {
  it("minimal profile covers salience without rigid templates", () => {
    const prompt = getPromptProfile("minimal");
    assert.equal(prompt, MINIMAL_PROMPT);
    const lowered = prompt.toLowerCase();
    for (const expected of [
      "reusable rules",
      "verified facts",
      "provenance",
      "user preferences",
      "pitfalls",
      "volatile",
      "screen",
      "no rigid template",
    ]) {
      assert.ok(lowered.includes(expected), `minimal prompt missing ${expected}`);
    }
  });

  it("guided profile adds read-and-verify scaffolding on top of minimal", () => {
    const prompt = getPromptProfile("guided");
    assert.equal(prompt, GUIDED_PROMPT);
    assert.ok(prompt.startsWith(MINIMAL_PROMPT));
    assert.ok(prompt.length > MINIMAL_PROMPT.length);
    const lowered = prompt.toLowerCase();
    for (const expected of [
      "read memory first",
      "before acting",
      "state hypotheses",
      "test hypotheses",
      "`verified`",
      "`unverified`",
    ]) {
      assert.ok(lowered.includes(expected), `guided prompt missing ${expected}`);
    }
  });

  for (const profile of ["minimal", "guided"]) {
    it(`neither ${profile} profile restricts notes to failures only`, () => {
      const lowered = getPromptProfile(profile).toLowerCase();
      for (const forbidden of ["only failures", "failures only", "only record failures"]) {
        assert.ok(!lowered.includes(forbidden));
      }
    });
  }

  for (const badProfile of [
    "",
    "default",
    "MINIMAL",
    "Guided",
    null,
    undefined,
    1,
    0,
    true,
    ["minimal"],
    { profile: "minimal" },
    Symbol("minimal"),
  ]) {
    it(`rejects unknown or invalid profile ${String(badProfile)}`, () => {
      assert.throws(() => getPromptProfile(badProfile), /prompt profile/);
    });
  }
});

describe("SessionCapture.sessionStart", () => {
  it("requires a MemStore instance", () => {
    assert.throws(() => new SessionCapture({} as MemStore), /MemStore/);
  });

  it("defaults to the configured prompt profile and returns snake_case wire keys", (t) => {
    const store = new MemStore(makeTempDir(t));
    const capture = new SessionCapture(store);

    const bundle = capture.sessionStart();
    assert.deepEqual(Object.keys(bundle).sort(), ["budget", "memory_md", "prompt", "warnings"]);
    assert.equal(bundle.prompt, MINIMAL_PROMPT);
    assert.equal(bundle.memory_md, DEFAULT_MEMORY_MD);
    assert.deepEqual(bundle.warnings, []);
    const budget: BudgetUsage = bundle.budget;
    assert.equal(budget.within_budget, true);
    assert.equal(budget.within_lines, true);
    assert.equal(budget.within_bytes, true);
    assert.equal(budget.lines, 1);
    assert.equal(budget.bytes, Buffer.byteLength(DEFAULT_MEMORY_MD, "utf8"));

    store.writeConfig({ ...store.readConfig(), prompt_profile: "guided" });
    const guidedBundle = capture.sessionStart();
    assert.equal(guidedBundle.prompt, GUIDED_PROMPT);
    assert.equal(capture.sessionStart(null).prompt, GUIDED_PROMPT);
  });

  it("explicit profile overrides config", (t) => {
    const store = new MemStore(makeTempDir(t));
    store.writeConfig({ ...DEFAULT_CONFIG, prompt_profile: "guided" });
    const capture = new SessionCapture(store);

    assert.equal(capture.sessionStart("minimal").prompt, MINIMAL_PROMPT);
    assert.equal(capture.sessionStart("guided").prompt, GUIDED_PROMPT);
  });

  it("rejects invalid profiles without reading or modifying memory", (t) => {
    const capture = makeCapture(makeTempDir(t));
    assert.throws(() => capture.sessionStart("unknown"), /prompt profile/);
    assert.throws(() => capture.sessionStart(""), /prompt profile/);
  });

  it("returns verbatim memory at the exact 200-line boundary", (t) => {
    const store = new MemStore(makeTempDir(t));
    const capture = new SessionCapture(store);
    const text = `${Array.from({ length: 199 }, (_, i) => `line ${i}\n`).join("")}${"x".repeat(128)}`;
    const cm = new ContextManager(store);
    cm.write(text);
    const expectedUsage = cm.measure(text);
    assert.equal(expectedUsage.lines, 200);

    const bundle = capture.sessionStart();
    assert.equal(bundle.memory_md, text);
    assert.deepEqual(bundle.warnings, []);
    assert.deepEqual(bundle.budget, expectedUsage);
    assert.equal(bundle.budget.within_budget, true);
  });

  it("returns verbatim memory at the exact byte boundary and for empty memory", (t) => {
    const store = new MemStore(
      makeTempDir(t),
    );
    store.writeConfig({ ...DEFAULT_CONFIG, max_context_lines: 10, max_context_bytes: 13 });
    const capture = new SessionCapture(store);
    const text = "你好世界\n";
    assert.equal(Buffer.byteLength(text, "utf8"), 13);
    atomicWriteText(store.memoryPath, text);

    const exact = capture.sessionStart();
    assert.equal(exact.memory_md, text);
    assert.deepEqual(exact.warnings, []);
    assert.equal(exact.budget.within_budget, true);

    atomicWriteText(store.memoryPath, "");
    const empty = capture.sessionStart();
    assert.equal(empty.memory_md, "");
    assert.deepEqual(empty.warnings, []);
    assert.deepEqual(empty.budget, {
      lines: 0,
      bytes: 0,
      estimated_tokens: 0,
      within_lines: true,
      within_bytes: true,
      within_budget: true,
    });
  });

  it("warns and omits memory when over the line budget without truncating the file", (t) => {
    const store = new MemStore(makeTempDir(t));
    const capture = new SessionCapture(store);
    const config = store.readConfig();
    const overBudget = Array.from({ length: config.max_context_lines + 5 }, (_, i) => `line ${i}\n`).join("");
    atomicWriteText(store.memoryPath, overBudget);

    const bundle = capture.sessionStart();
    assert.equal(bundle.memory_md, "");
    assert.deepEqual(bundle.warnings, [
      `MEMORY.md exceeds context budget (lines ${config.max_context_lines + 5} > max_context_lines ${config.max_context_lines}); omitted from session start without truncation. Run 'mem dream' to consolidate.`,
    ]);
    assert.equal(bundle.budget.within_lines, false);
    assert.equal(bundle.budget.within_bytes, true);
    assert.equal(bundle.budget.within_budget, false);
    assert.equal(bundle.budget.lines, config.max_context_lines + 5);
    assert.equal(readFileSync(store.memoryPath, "utf8"), overBudget);
  });

  it("warns and omits memory when multibyte UTF-8 exceeds the byte budget", (t) => {
    const store = new MemStore(makeTempDir(t));
    store.writeConfig({ ...DEFAULT_CONFIG, max_context_lines: 10, max_context_bytes: 12 });
    const capture = new SessionCapture(store);
    const overBudget = "你好世界\n";
    atomicWriteText(store.memoryPath, overBudget);

    const bundle = capture.sessionStart();
    assert.equal(bundle.memory_md, "");
    assert.equal(bundle.warnings.length, 1);
    assert.equal(
      bundle.warnings[0],
      "MEMORY.md exceeds context budget (bytes 13 > max_context_bytes 12); omitted from session start without truncation. Run 'mem dream' to consolidate.",
    );
    assert.equal(bundle.budget.bytes, 13);
    assert.equal(bundle.budget.estimated_tokens, estimateTokens(overBudget));
    assert.equal(bundle.budget.within_lines, true);
    assert.equal(bundle.budget.within_bytes, false);
    assert.equal(bundle.budget.within_budget, false);
    assert.equal(readFileSync(store.memoryPath, "utf8"), overBudget);
  });

  it("reports both line and byte violations in a single warning", (t) => {
    const store = new MemStore(makeTempDir(t));
    store.writeConfig({ ...DEFAULT_CONFIG, max_context_lines: 2, max_context_bytes: 10 });
    const capture = new SessionCapture(store);
    const overBudget = "alpha beta gamma\ndelta epsilon\nzeta\n";
    atomicWriteText(store.memoryPath, overBudget);

    const bundle = capture.sessionStart();
    assert.equal(bundle.memory_md, "");
    assert.deepEqual(bundle.warnings, [
      "MEMORY.md exceeds context budget (lines 3 > max_context_lines 2; bytes 36 > max_context_bytes 10); omitted from session start without truncation. Run 'mem dream' to consolidate.",
    ]);
    assert.equal(bundle.budget.within_lines, false);
    assert.equal(bundle.budget.within_bytes, false);
    assert.equal(readFileSync(store.memoryPath, "utf8"), overBudget);
  });
});

describe("SessionCapture.recordEvent", () => {
  it("appends tamper-evident events with metadata", (t) => {
    const capture = makeCapture(makeTempDir(t));

    const first = capture.recordEvent("sess-1", "user", "message", "Hello");
    const second = capture.recordEvent(
      "sess-1",
      "assistant",
      "tool_call",
      "search(query='mt moon')",
      { tool: "search" },
    );

    assert.equal(first.id, "evt_000001");
    assert.equal(second.id, "evt_000002");
    assert.equal(second.prev_hash, first.hash);
    assert.deepEqual(second.metadata, { tool: "search" });
    assert.deepEqual(first.metadata, {});
    const transcripts = new TranscriptStore(capture.store);
    assert.deepEqual(
      transcripts.readSession("sess-1").map((event) => event.content),
      ["Hello", "search(query='mt moon')"],
    );
    assert.equal(transcripts.verifyChain("sess-1"), true);
  });

  for (const [sessionId, role, kind] of [
    ["../escape", "user", "message"],
    ["sess-1", "invalid-role", "message"],
    ["sess-1", "user", "invalid-kind"],
  ]) {
    it(`rejects invalid arguments (${sessionId}, ${role}, ${kind})`, (t) => {
      const capture = makeCapture(makeTempDir(t));
      assert.throws(() => capture.recordEvent(sessionId, role, kind, "content"));
      assert.deepEqual(new TranscriptStore(capture.store).listSessions(), []);
    });
  }
});

describe("SessionCapture.recordNote", () => {
  it("defaults to unverified and supports verified notes with provenance and tags", (t) => {
    const capture = makeCapture(makeTempDir(t));
    const event = capture.recordEvent("sess-1", "assistant", "message", "Observed build command");
    const ref = `${event.session_id}:${event.id}`;

    const unverified = capture.recordNote(
      "Project uses `uv run pytest`",
      "sess-1",
      [ref],
      ["testing", "python"],
    );
    const verified = capture.recordNote({
      body: "User prefers concise answers",
      sessionId: "sess-1",
      tags: ["preference"],
      verified: true,
    });

    assert.equal(unverified.status, "unverified");
    assert.deepEqual(unverified.source_events, [ref]);
    assert.deepEqual(unverified.tags, ["testing", "python"]);
    assert.equal(verified.status, "verified");
    assert.deepEqual(verified.source_events, []);
    assert.deepEqual(verified.tags, ["preference"]);
    const stored = new NoteStore(capture.store);
    assert.deepEqual(stored.get(unverified.id), unverified);
    assert.deepEqual(stored.get(verified.id), verified);
  });

  for (const badVerified of ["yes", 1, 0, null, NaN]) {
    it(`rejects non-boolean verified (${String(badVerified)})`, (t) => {
      const capture = makeCapture(makeTempDir(t));
      assert.throws(
        () =>
          capture.recordNote({
            body: "Some rule",
            sessionId: "sess-1",
            verified: badVerified as unknown as boolean,
          }),
        /verified/,
      );
      assert.throws(
        () => capture.recordNote("Some rule", "sess-1", [], [], badVerified as unknown as boolean),
        /verified/,
      );
      assert.deepEqual(new NoteStore(capture.store).list(), []);
    });
  }

  for (const badBody of ["", "   \n", "\u0085\u00a0\u001c"]) {
    it(`rejects blank body ${JSON.stringify(badBody)}`, (t) => {
      const capture = makeCapture(makeTempDir(t));
      assert.throws(() => capture.recordNote(badBody, "sess-1"), /body/);
      assert.deepEqual(new NoteStore(capture.store).list(), []);
    });
  }
});

describe("SessionCapture.recordFeedback", () => {
  it("marks cited notes verified when correct and leaves uncited notes untouched", (t) => {
    const capture = makeCapture(makeTempDir(t));
    const first = capture.recordNote("Rule A", "sess-1");
    const second = capture.recordNote("Rule B", "sess-1", [], [], false);
    const untouched = capture.recordNote("Rule C", "sess-1");

    const event = capture.recordFeedback(
      "sess-1",
      "Both Rule A and Rule B worked as expected.",
      true,
      [first.id, second.id],
    );

    assert.equal(event.kind, "feedback");
    assert.equal(event.role, "user");
    assert.equal(event.content, "Both Rule A and Rule B worked as expected.");
    assert.deepEqual(event.metadata, { correct: true, note_ids: [first.id, second.id] });

    const notes = new NoteStore(capture.store);
    const ref = `${event.session_id}:${event.id}`;
    const updatedFirst = notes.get(first.id);
    const updatedSecond = notes.get(second.id);
    assert.equal(updatedFirst.status, "verified");
    assert.equal(updatedSecond.status, "verified");
    assert.deepEqual(updatedFirst.source_events, [ref]);
    assert.deepEqual(updatedSecond.source_events, [ref]);
    assert.equal(notes.get(untouched.id).status, "unverified");
  });

  it("marks cited notes stale when incorrect", (t) => {
    const capture = makeCapture(makeTempDir(t));
    const note = capture.recordNote("PokeCenter is east of Mt. Moon", "sess-1", [], [], true);

    const event = capture.recordFeedback(
      "sess-1",
      "Correction: PokeCenter is west of Mt. Moon, not east.",
      false,
      [note.id],
    );

    const updated = new NoteStore(capture.store).get(note.id);
    const ref = `${event.session_id}:${event.id}`;
    assert.equal(updated.status, "stale");
    assert.deepEqual(updated.source_events, [ref]);
    assert.deepEqual(event.metadata, { correct: false, note_ids: [note.id] });
  });

  it("supports repeated transitions and deduplicates note IDs and citations", (t) => {
    const capture = makeCapture(makeTempDir(t));
    const note = capture.recordNote("Hypothesis", "sess-1");
    const notes = new NoteStore(capture.store);

    const firstEvent = capture.recordFeedback(
      "sess-1",
      "Confirmed",
      true,
      new Set([note.id, note.id]),
    );
    assert.equal(notes.get(note.id).status, "verified");
    assert.deepEqual(notes.get(note.id).source_events, [`sess-1:${firstEvent.id}`]);
    assert.deepEqual(firstEvent.metadata, { correct: true, note_ids: [note.id] });

    const secondEvent = capture.recordFeedback({
      sessionId: "sess-1",
      content: "Actually confirmed again",
      correct: true,
      noteIds: [note.id],
    });
    assert.deepEqual(notes.get(note.id).source_events, [
      `sess-1:${firstEvent.id}`,
      `sess-1:${secondEvent.id}`,
    ]);

    const thirdEvent = capture.recordFeedback("sess-1", "Contradicted by new evidence", false, [
      note.id,
    ]);
    const updated = notes.get(note.id);
    assert.equal(updated.status, "stale");
    assert.deepEqual(updated.source_events, [
      `sess-1:${firstEvent.id}`,
      `sess-1:${secondEvent.id}`,
      `sess-1:${thirdEvent.id}`,
    ]);
  });

  it("accepts generator iterables for noteIds", (t) => {
    const capture = makeCapture(makeTempDir(t));
    const note = capture.recordNote("Generator rule", "sess-1");
    function* ids(): Generator<string> {
      yield note.id;
      yield note.id;
    }
    const event = capture.recordFeedback("sess-1", "Works", true, ids());
    assert.deepEqual(event.metadata, { correct: true, note_ids: [note.id] });
    assert.equal(new NoteStore(capture.store).get(note.id).status, "verified");
  });

  it("without noteIds only logs the feedback event", (t) => {
    const capture = makeCapture(makeTempDir(t));
    const event = capture.recordFeedback("sess-1", "General grading feedback", true);
    assert.deepEqual(event.metadata, { correct: true, note_ids: [] });
    assert.equal(new TranscriptStore(capture.store).readSession("sess-1").length, 1);
  });

  it("missing note leaves transcripts and all cited notes untouched", (t) => {
    const capture = makeCapture(makeTempDir(t));
    const existing = capture.recordNote("Existing rule", "sess-1");

    assert.throws(
      () =>
        capture.recordFeedback("sess-1", "Feedback citing a missing note", true, [
          existing.id,
          "note-20261203-deadbe",
        ]),
      /Note not found/,
    );

    assert.equal(new NoteStore(capture.store).get(existing.id).status, "unverified");
    assert.deepEqual(new TranscriptStore(capture.store).readSession("sess-1"), []);
  });

  const invalidCases: Array<{ label: string; run: (c: SessionCapture, id: string) => void; match: RegExp }> = [
    {
      label: "string correct",
      run: (c, id) => c.recordFeedback("sess-1", "Feedback", "yes" as unknown as boolean, [id]),
      match: /correct/,
    },
    {
      label: "numeric correct",
      run: (c, id) => c.recordFeedback("sess-1", "Feedback", 1 as unknown as boolean, [id]),
      match: /correct/,
    },
    {
      label: "string noteIds",
      run: (c) => c.recordFeedback("sess-1", "Feedback", true, "not-a-list" as unknown as string[]),
      match: /note_ids/,
    },
    {
      label: "plain object noteIds",
      run: (c) =>
        c.recordFeedback("sess-1", "Feedback", true, { 0: "note" } as unknown as string[]),
      match: /note_ids/,
    },
    {
      label: "Map noteIds",
      run: (c, id) =>
        c.recordFeedback("sess-1", "Feedback", true, new Map([[id, true]]) as unknown as string[]),
      match: /note_ids/,
    },
    {
      label: "Buffer noteIds",
      run: (c) =>
        c.recordFeedback("sess-1", "Feedback", true, Buffer.from("note") as unknown as string[]),
      match: /note_ids/,
    },
    {
      label: "null noteIds",
      run: (c) => c.recordFeedback("sess-1", "Feedback", true, null as unknown as string[]),
      match: /note_ids/,
    },
    {
      label: "non-string item in noteIds",
      run: (c) => c.recordFeedback("sess-1", "Feedback", true, ["ok", 123] as unknown as string[]),
      match: /note_ids/,
    },
    {
      label: "empty item in noteIds",
      run: (c, id) => c.recordFeedback("sess-1", "Feedback", true, [id, ""]),
      match: /note_ids/,
    },
    {
      label: "Python-whitespace-only item in noteIds",
      run: (c, id) => c.recordFeedback("sess-1", "Feedback", true, [id, "\u0085\u001c"]),
      match: /note_ids/,
    },
    {
      label: "unsafe noteId path traversal",
      run: (c, id) => c.recordFeedback("sess-1", "Feedback", true, [id, "../escape"]),
      match: /note_id/,
    },
  ];

  for (const { label, run, match } of invalidCases) {
    it(`rejects ${label} before writing any transcript or note update`, (t) => {
      const capture = makeCapture(makeTempDir(t));
      const note = capture.recordNote("Existing rule", "sess-1");
      assert.throws(() => run(capture, note.id), match);
      assert.equal(new NoteStore(capture.store).get(note.id).status, "unverified");
      assert.deepEqual(new TranscriptStore(capture.store).readSession("sess-1"), []);
    });
  }
});

describe("online capture workflow", () => {
  it("runs the guided session-start -> event -> note -> feedback -> curated start loop", (t) => {
    const store = new MemStore(makeTempDir(t));
    store.writeConfig({ ...DEFAULT_CONFIG, prompt_profile: "guided" });
    const capture = new SessionCapture(store);

    const start = capture.sessionStart();
    assert.equal(start.prompt, GUIDED_PROMPT);

    const event = capture.recordEvent("sess-1", "tool", "tool_result", "Tests pass with pytest -q");
    const note = capture.recordNote("Run tests with `uv run pytest -q`", "sess-1", [
      `${event.session_id}:${event.id}`,
    ], ["testing"]);
    capture.recordFeedback("sess-1", "Correct, that is the test command.", true, [note.id]);

    const curated = "# Memory Index\n\n- Run tests with `uv run pytest -q` (verified)\n";
    new ContextManager(store).write(curated);
    const nextStart = capture.sessionStart();

    assert.equal(nextStart.memory_md, curated);
    assert.deepEqual(nextStart.warnings, []);
    assert.equal(new NoteStore(store).get(note.id).status, "verified");
    assert.equal(new TranscriptStore(store).verifyChain("sess-1"), true);
  });
});

describe("Python parity", () => {
  it("matches Python MINIMAL_PROMPT, GUIDED_PROMPT, and profile errors verbatim", (t) => {
    const python = resolvePython();
    const root = makeTempDir(t);
    const py = runPython<{
      minimal: string;
      guided: string;
      errors: Record<string, string>;
    }>(
      python,
      root,
      [
        "import json, os",
        "from mem.prompts import MINIMAL_PROMPT, GUIDED_PROMPT, get_prompt_profile",
        "errors = {}",
        "for bad in ['', 'default', 'MINIMAL', None, 1, ['minimal']]:",
        "    try:",
        "        get_prompt_profile(bad)",
        "    except ValueError as exc:",
        "        errors[repr(bad)] = str(exc)",
        "print(json.dumps({'minimal': MINIMAL_PROMPT, 'guided': GUIDED_PROMPT, 'errors': errors}, ensure_ascii=False))",
      ].join("\n"),
    );

    assert.equal(MINIMAL_PROMPT, py.minimal);
    assert.equal(GUIDED_PROMPT, py.guided);
    assert.deepEqual(Object.keys(py.errors).sort(), [
      "''",
      "'MINIMAL'",
      "'default'",
      "1",
      "None",
      "['minimal']",
    ]);
    for (const [bad, rendered] of [
      ["", '""'],
      ["default", '"default"'],
      ["MINIMAL", '"MINIMAL"'],
      [null, "null"],
      [1, "1"],
    ] as const) {
      assert.throws(
        () => getPromptProfile(bad),
        new RegExp(
          escapeRegExp(`Unknown prompt profile ${rendered}; expected one of ["guided","minimal"]`),
        ),
      );
    }
  });

  it("matches Python session_start bundles and warnings across budget states", (t) => {
    const python = resolvePython();
    const states = [
      { name: "default", lines: 200, bytes: 25600, text: DEFAULT_MEMORY_MD },
      {
        name: "over-lines",
        lines: 200,
        bytes: 25600,
        text: Array.from({ length: 205 }, (_, i) => `line ${i}\n`).join(""),
      },
      { name: "over-bytes", lines: 10, bytes: 12, text: "你好世界\n" },
      { name: "over-both", lines: 2, bytes: 10, text: "alpha beta gamma\ndelta epsilon\nzeta\n" },
    ];

    for (const state of states) {
      const tsRoot = makeTempDir(t);
      const pyRoot = makeTempDir(t);
      for (const root of [tsRoot, pyRoot]) {
        const store = new MemStore(root);
        store.writeConfig({
          ...DEFAULT_CONFIG,
          max_context_lines: state.lines,
          max_context_bytes: state.bytes,
          prompt_profile: "guided",
        });
        atomicWriteText(store.memoryPath, state.text);
      }

      const tsBundle = new SessionCapture(new MemStore(tsRoot)).sessionStart();
      const pyBundle = runPython<{
        memory_md: string;
        prompt: string;
        budget: BudgetUsage;
        warnings: string[];
      }>(
        python,
        pyRoot,
        [
          "import json, os",
          "from dataclasses import asdict",
          "from mem.store import MemStore",
          "from mem.capture import SessionCapture",
          "store = MemStore(os.environ['MEM_TEST_ROOT'])",
          "bundle = SessionCapture(store).session_start()",
          "bundle['budget'] = asdict(bundle['budget'])",
          "print(json.dumps(bundle, ensure_ascii=False))",
        ].join("\n"),
      );
      assert.deepEqual(tsBundle, pyBundle, `session_start mismatch for ${state.name}`);
    }
  });

  it("shares transcripts, notes, and feedback provenance bidirectionally with Python", (t) => {
    const python = resolvePython();
    const root = makeTempDir(t);
    const store = new MemStore(root);
    const capture = new SessionCapture(store);

    const tsEvent = capture.recordEvent("sess-ts", "assistant", "message", "TS observed WEST exit", {
      source: "ts",
    });
    const tsNote = capture.recordNote("Mt. Moon exit is west", "sess-ts", [
      `${tsEvent.session_id}:${tsEvent.id}`,
    ], ["route"]);
    capture.recordFeedback("sess-ts", "Confirmed west", true, [tsNote.id]);

    const pyRead = runPython<{
      chain_ok: boolean;
      status: string;
      sources: string[];
      py_event: TranscriptEvent;
      py_note: MemoryNote;
      errors: Record<string, string>;
    }>(
      python,
      root,
      [
        "import json, os",
        "from mem.store import MemStore",
        "from mem.capture import SessionCapture",
        "from mem.notes import NoteStore",
        "from mem.transcripts import TranscriptStore",
        "store = MemStore(os.environ['MEM_TEST_ROOT'])",
        "capture = SessionCapture(store)",
        "notes = NoteStore(store)",
        "ts_note = notes.list()[0]",
        "assert ts_note.status == 'verified'",
        "py_event = capture.record_event('sess-py', 'user', 'message', 'Python feedback session', metadata={'correct': True})",
        "py_note = capture.record_note('Use pytest -q', 'sess-py', source_events=[f\"sess-py:{py_event.id}\"], tags=['testing'])",
        "capture.record_feedback('sess-py', 'Works', correct=True, note_ids=[py_note.id])",
        "capture.record_feedback('sess-py', 'Contradicted', correct=False, note_ids=[py_note.id])",
        "errors = {}",
        "try:",
        "    capture.record_feedback('sess-py', 'bad', correct=True, note_ids=[py_note.id, 'note-20261203-deadbe'])",
        "except KeyError as exc:",
        "    errors['missing'] = type(exc).__name__",
        "try:",
        "    capture.record_note('x', 'sess-py', verified=1)",
        "except ValueError as exc:",
        "    errors['verified'] = str(exc)",
        "print(json.dumps({",
        "    'chain_ok': TranscriptStore(store).verify_chain('sess-ts') and TranscriptStore(store).verify_chain('sess-py'),",
        "    'status': ts_note.status,",
        "    'sources': ts_note.source_events,",
        "    'py_event': py_event.to_dict(),",
        "    'py_note': notes.get(py_note.id).to_dict(),",
        "    'errors': errors,",
        "}, ensure_ascii=False))",
      ].join("\n"),
    );

    assert.equal(pyRead.chain_ok, true);
    assert.equal(pyRead.status, "verified");
    assert.deepEqual(pyRead.sources, [`sess-ts:evt_000001`, `sess-ts:evt_000002`]);
    assert.equal(pyRead.py_event.role, "user");
    assert.equal(pyRead.py_note.status, "stale");
    assert.deepEqual(pyRead.py_note.source_events, [
      "sess-py:evt_000001",
      "sess-py:evt_000002",
      "sess-py:evt_000003",
    ]);
    assert.deepEqual(pyRead.errors, {
      missing: "KeyError",
      verified: "verified must be a bool, got int",
    });

    const tsTranscripts = new TranscriptStore(store);
    assert.equal(tsTranscripts.verifyChain("sess-ts"), true);
    assert.equal(tsTranscripts.verifyChain("sess-py"), true);
    const tsNotes = new NoteStore(store);
    const tsPyNote = tsNotes.get(pyRead.py_note.id);
    assert.equal(tsPyNote.status, "stale");
    assert.deepEqual(tsPyNote.source_events, [
      "sess-py:evt_000001",
      "sess-py:evt_000002",
      "sess-py:evt_000003",
    ]);
    assert.equal(tsNotes.list().length, 2);
  });
});
