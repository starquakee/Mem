import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import {
  ACTIVE_STATUSES,
  AUDIT_INSTRUCTIONS,
  AuditResult,
  AuditValidationError,
  type AuditPayload,
  auditNotes,
  deterministicAudit,
} from "../../src/dream-audit.js";
import type { Dreamer } from "../../src/llm/index.js";
import { ScriptedDreamer, type StageHandler } from "../../src/llm/index.js";
import { NOTE_STATUSES, type NoteStatus } from "../../src/models.js";
import { NoteStore } from "../../src/notes.js";
import { MemStore } from "../../src/store.js";
import { TranscriptStore } from "../../src/transcripts.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

function makeTempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "mem-dream-audit-test-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeStores(root: string): {
  store: MemStore;
  transcripts: TranscriptStore;
  notes: NoteStore;
} {
  const store = new MemStore(root);
  return { store, transcripts: new TranscriptStore(store), notes: new NoteStore(store) };
}

function validCorrection(
  noteId: string,
  evidenceEvent: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    note_id: noteId,
    new_body: "PokeCenter is on the west side",
    new_status: "verified",
    reason: "Transcript ground truth",
    evidence_event: evidenceEvent,
    ...overrides,
  };
}

function snapshotNotes(store: MemStore): Record<string, string> {
  const snapshot: Record<string, string> = {};
  const names = readdirSync(store.notesDir)
    .filter((name) => name.endsWith(".md"))
    .sort();
  for (const name of names) {
    snapshot[name] = readFileSync(path.join(store.notesDir, name), "utf8");
  }
  return snapshot;
}

function scriptedAudit(handler: StageHandler): ScriptedDreamer {
  return new ScriptedDreamer({ handlers: { audit: handler } });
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
      ["-c", "import sys; assert sys.version_info >= (3, 11); import mem.dream_audit"],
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
  throw new Error("No Python >= 3.11 interpreter could import mem.dream_audit");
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

describe("auditNotes payload", () => {
  it("sends only active notes with resolved and unresolved transcript events", async (t) => {
    const { store, transcripts, notes } = makeStores(makeTempDir(t));
    const evt1 = transcripts.append(
      "sess-1",
      "assistant",
      "message",
      "Walking out of PokeCenter at the WEST entrance",
    );
    const evt2 = transcripts.append(
      "sess-1",
      "tool",
      "tool_result",
      "Bumped into a one-way ledge",
      { ledge: 1 },
    );
    const wrong = notes.create({
      body: "PokeCenter is on the east side",
      sessionId: "sess-1",
      sourceEvents: [`sess-1:${evt1.id}`, "sess-1:evt_999999", "malformed-ref"],
      tags: ["route"],
    });
    const confirmed = notes.create({
      body: "One-way ledge blocks return",
      sessionId: "sess-1",
      sourceEvents: [`sess-1:${evt2.id}`],
      status: "verified",
    });
    notes.create({ body: "Obsolete rumor", sessionId: "sess-1", status: "stale" });

    let captured: AuditPayload | undefined;
    const dreamer = scriptedAudit((payload) => {
      captured = payload as unknown as AuditPayload;
      return { corrections: [] };
    });

    const result = await auditNotes(store, dreamer);

    assert.ok(result instanceof AuditResult);
    assert.deepEqual(result.toDict(), { checked: 2, corrected: 0, items: [] });
    assert.ok(captured);
    assert.equal(captured.instructions, AUDIT_INSTRUCTIONS);
    assert.deepEqual(
      captured.session_events["sess-1"].map((event) => event.id),
      [evt1.id, evt2.id],
    );
    assert.deepEqual(
      captured.notes.map((item) => item.id),
      [wrong.id, confirmed.id].sort(),
    );

    const byId = new Map(captured.notes.map((item) => [item.id, item]));
    const wrongPayload = byId.get(wrong.id);
    assert.ok(wrongPayload);
    assert.equal(wrongPayload.body, "PokeCenter is on the east side");
    assert.equal(wrongPayload.status, "unverified");
    assert.deepEqual(wrongPayload.tags, ["route"]);
    assert.deepEqual(wrongPayload.source_events, [
      `sess-1:${evt1.id}`,
      "sess-1:evt_999999",
      "malformed-ref",
    ]);
    assert.equal(wrongPayload.resolved_events.length, 3);
    assert.equal(wrongPayload.resolved_events[0].resolved, true);
    assert.equal(wrongPayload.resolved_events[0].ref, `sess-1:${evt1.id}`);
    assert.equal(
      wrongPayload.resolved_events[0].content,
      "Walking out of PokeCenter at the WEST entrance",
    );
    assert.deepEqual(wrongPayload.resolved_events[0].metadata, {});
    assert.equal(wrongPayload.resolved_events[1].resolved, false);
    assert.equal(wrongPayload.resolved_events[1].content, null);
    assert.equal(wrongPayload.resolved_events[2].resolved, false);
    assert.equal(wrongPayload.resolved_events[2].content, null);

    const confirmedPayload = byId.get(confirmed.id);
    assert.ok(confirmedPayload);
    assert.equal(confirmedPayload.status, "verified");
    assert.deepEqual(confirmedPayload.resolved_events[0].metadata, { ledge: 1 });
  });

  it("includes sessions referenced only by source_events in session_events", async (t) => {
    const { store, transcripts, notes } = makeStores(makeTempDir(t));
    const foreign = transcripts.append("foreign-sess", "user", "message", "West side proof");
    notes.create({
      body: "East side claim",
      sessionId: "home-sess",
      sourceEvents: [`foreign-sess:${foreign.id}`],
    });
    transcripts.append("unrelated-sess", "assistant", "message", "Unrelated");

    let captured: AuditPayload | undefined;
    await auditNotes(
      store,
      scriptedAudit((payload) => {
        captured = payload as unknown as AuditPayload;
        return { corrections: [] };
      }),
    );

    assert.ok(captured);
    assert.deepEqual(Object.keys(captured.session_events), ["foreign-sess", "home-sess"]);
    assert.equal(captured.session_events["foreign-sess"][0].ref, `foreign-sess:${foreign.id}`);
  });

  it("handles an empty store without touching any files", async (t) => {
    const { store } = makeStores(makeTempDir(t));
    let captured: AuditPayload | undefined;
    const result = await auditNotes(
      store,
      scriptedAudit((payload) => {
        captured = payload as unknown as AuditPayload;
        return { corrections: [] };
      }),
    );
    assert.deepEqual(result.toDict(), { checked: 0, corrected: 0, items: [] });
    assert.ok(captured);
    assert.deepEqual(captured.notes, []);
    assert.deepEqual(captured.session_events, {});
  });
});

describe("auditNotes external dreamer payload compaction", () => {
  it("skips completeJson on direct external calls when there are 0 active notes", async (t) => {
    const empty = makeStores(makeTempDir(t));
    let calls = 0;
    const external: Dreamer = {
      async completeJson() {
        calls += 1;
        return { corrections: [] };
      },
    };

    const emptyResult = await auditNotes(empty.store, external);
    assert.deepEqual(emptyResult.toDict(), { checked: 0, corrected: 0, items: [] });
    assert.equal(calls, 0);

    const staleOnly = makeStores(makeTempDir(t));
    staleOnly.notes.create({ body: "Archived note", sessionId: "sess-1", status: "stale" });
    const staleResult = await auditNotes(staleOnly.store, external);
    assert.deepEqual(staleResult.toDict(), { checked: 0, corrected: 0, items: [] });
    assert.equal(calls, 0);

    staleOnly.notes.create({ body: "Active note", sessionId: "sess-1" });
    const activeResult = await auditNotes(staleOnly.store, external);
    assert.deepEqual(activeResult.toDict(), { checked: 1, corrected: 0, items: [] });
    assert.equal(calls, 1);
  });

  it("caps session_events to cited ±5 plus 40 recent events and truncates content to 2,000 code points", async (t) => {
    const { store, transcripts, notes } = makeStores(makeTempDir(t));
    for (let seq = 1; seq <= 80; seq += 1) {
      const content =
        seq === 1 ? "x".repeat(2500) : seq === 10 ? "🚀".repeat(2100) : `Event ${seq}`;
      transcripts.append("sess-long", "assistant", "message", content);
    }
    for (let seq = 1; seq <= 6; seq += 1) {
      transcripts.append("sess-recent", "user", "message", seq === 1 ? "y".repeat(2500) : `Recent ${seq}`);
    }
    for (let seq = 1; seq <= 5; seq += 1) {
      transcripts.append("sess-stale", "user", "message", `Stale ${seq}`);
    }

    const cited = notes.create({
      body: "Cited note",
      sessionId: "sess-long",
      sourceEvents: ["sess-long:evt_000010"],
    });
    notes.create({ body: "Uncited note", sessionId: "sess-recent" });
    notes.create({ body: "Stale note", sessionId: "sess-stale", status: "stale" });

    let externalPayload: AuditPayload | undefined;
    const external: Dreamer = {
      async completeJson(stage, payload) {
        assert.equal(stage, "audit");
        externalPayload = payload as unknown as AuditPayload;
        return { corrections: [] };
      },
    };

    const externalResult = await auditNotes(store, external);
    assert.deepEqual(externalResult.toDict(), { checked: 2, corrected: 0, items: [] });
    assert.ok(externalPayload);
    assert.deepEqual(Object.keys(externalPayload.session_events).sort(), ["sess-long", "sess-recent"]);

    const expectedLongSeqs = [
      ...Array.from({ length: 11 }, (_, i) => i + 5),
      ...Array.from({ length: 40 }, (_, i) => i + 41),
    ];
    assert.deepEqual(
      externalPayload.session_events["sess-long"].map((event) => event.seq),
      expectedLongSeqs,
    );
    assert.deepEqual(
      externalPayload.session_events["sess-recent"].map((event) => event.seq),
      [1, 2, 3, 4, 5, 6],
    );

    for (const sessionEvents of Object.values(externalPayload.session_events)) {
      for (const event of sessionEvents) {
        assert.ok(typeof event.content === "string");
        assert.ok(Array.from(event.content).length <= 2000);
      }
    }

    const citedEvent = externalPayload.session_events["sess-long"].find(
      (event) => event.ref === "sess-long:evt_000010",
    );
    assert.ok(citedEvent);
    assert.equal(citedEvent.content, "🚀".repeat(2000));
    assert.equal(externalPayload.session_events["sess-recent"][0].content, "y".repeat(2000));

    const citedNote = externalPayload.notes.find((note) => note.id === cited.id);
    assert.ok(citedNote);
    assert.equal(citedNote.resolved_events[0].content, "🚀".repeat(2000));

    let scriptedPayload: AuditPayload | undefined;
    const scripted = new ScriptedDreamer({
      handlers: {
        audit: (payload) => {
          scriptedPayload = payload as unknown as AuditPayload;
          return { corrections: [] };
        },
      },
    });
    await auditNotes(store, scripted);

    assert.ok(scriptedPayload);
    assert.equal(scriptedPayload.session_events["sess-long"].length, 80);
    assert.equal(scriptedPayload.session_events["sess-long"][0].content, "x".repeat(2500));
    assert.equal(scriptedPayload.session_events["sess-long"][9].content, "🚀".repeat(2100));
    assert.equal(scriptedPayload.session_events["sess-recent"][0].content, "y".repeat(2500));
    const scriptedCited = scriptedPayload.notes.find((note) => note.id === cited.id);
    assert.ok(scriptedCited);
    assert.equal(scriptedCited.resolved_events[0].content, "🚀".repeat(2100));
  });
});

describe("auditNotes LLM corrections", () => {
  it("applies an LLM-proposed correction and appends new evidence provenance", async (t) => {
    const { store, transcripts, notes } = makeStores(makeTempDir(t));
    const evt1 = transcripts.append("sess-1", "assistant", "message", "Guess: PokeCenter is east");
    const evt2 = transcripts.append("sess-1", "user", "feedback", "Actually exited at WEST entrance");
    const note = notes.create({
      body: "PokeCenter is on the east side",
      sessionId: "sess-1",
      sourceEvents: [`sess-1:${evt1.id}`],
      tags: ["route", "mt-moon"],
    });

    const dreamer = scriptedAudit(() => ({
      corrections: [
        validCorrection(note.id, `sess-1:${evt2.id}`, {
          reason: "User feedback confirms west entrance",
        }),
      ],
    }));

    const result = await auditNotes(store, dreamer);

    assert.equal(result.checked, 1);
    assert.equal(result.corrected, 1);
    assert.deepEqual(result.items, [
      {
        note_id: note.id,
        old_body: "PokeCenter is on the east side",
        new_body: "PokeCenter is on the west side",
        old_status: "unverified",
        new_status: "verified",
        reason: "User feedback confirms west entrance",
        evidence_event: `sess-1:${evt2.id}`,
      },
    ]);

    const stored = notes.get(note.id);
    assert.equal(stored.body, "PokeCenter is on the west side");
    assert.equal(stored.status, "verified");
    assert.deepEqual(stored.source_events, [`sess-1:${evt1.id}`, `sess-1:${evt2.id}`]);
    assert.deepEqual(stored.tags, ["route", "mt-moon"]);
    assert.equal(stored.use_count, 0);
    assert.equal(stored.created_at, note.created_at);
  });

  it("does not duplicate an evidence event already in source_events", async (t) => {
    const { store, transcripts, notes } = makeStores(makeTempDir(t));
    const evt = transcripts.append("sess-1", "user", "message", "West entrance confirmed");
    const note = notes.create({
      body: "PokeCenter is on the east side",
      sessionId: "sess-1",
      sourceEvents: [`sess-1:${evt.id}`],
    });

    const dreamer = scriptedAudit(() => ({
      corrections: [validCorrection(note.id, `sess-1:${evt.id}`)],
    }));
    const result = await auditNotes(store, dreamer);

    assert.equal(result.corrected, 1);
    assert.deepEqual(notes.get(note.id).source_events, [`sess-1:${evt.id}`]);
  });

  for (const newStatus of [...ACTIVE_STATUSES, "stale"] as NoteStatus[]) {
    it(`accepts valid new_status ${JSON.stringify(newStatus)}`, async (t) => {
      const { store, transcripts, notes } = makeStores(makeTempDir(t));
      const evt = transcripts.append("sess-1", "tool", "tool_result", "Observed west entrance");
      const note = notes.create({
        body: "PokeCenter is on the east side",
        sessionId: "sess-1",
        status: "verified",
      });

      const dreamer = scriptedAudit(() => ({
        corrections: [validCorrection(note.id, `sess-1:${evt.id}`, { new_status: newStatus })],
      }));
      const result = await auditNotes(store, dreamer);

      assert.equal(result.corrected, 1);
      assert.equal(notes.get(note.id).status, newStatus);
    });
  }

  it("treats a missing corrections key as an empty list", async (t) => {
    const { store, notes } = makeStores(makeTempDir(t));
    const note = notes.create({
      body: "PokeCenter is on the west side",
      sessionId: "sess-1",
    });
    const result = await auditNotes(store, scriptedAudit(() => ({})));

    assert.deepEqual(result.toDict(), { checked: 1, corrected: 0, items: [] });
    assert.equal(notes.get(note.id).body, "PokeCenter is on the west side");
  });
});

describe("auditNotes validation (all-or-nothing)", () => {
  const invalidCases: Array<{
    label: string;
    patch: Record<string, unknown>;
    rawEntry?: "duplicate" | "not-a-dict";
    expectedCode: string;
  }> = [
    {
      label: "unknown note",
      patch: { note_id: "note-20990101-ffffff" },
      expectedCode: "unknown_note",
    },
    { label: "path traversal note_id", patch: { note_id: "../escape" }, expectedCode: "invalid_note_id" },
    { label: "empty note_id", patch: { note_id: "" }, expectedCode: "invalid_note_id" },
    { label: "non-string note_id", patch: { note_id: ["unhashable"] }, expectedCode: "invalid_note_id" },
    { label: "inactive stale note", patch: { __stale__: true }, expectedCode: "inactive_note" },
    { label: "blank new_body", patch: { new_body: "   " }, expectedCode: "invalid_new_body" },
    { label: "null new_body", patch: { new_body: null }, expectedCode: "invalid_new_body" },
    { label: "numeric new_body", patch: { new_body: 123 }, expectedCode: "invalid_new_body" },
    { label: "unknown new_status", patch: { new_status: "confirmed" }, expectedCode: "invalid_new_status" },
    { label: "null new_status", patch: { new_status: null }, expectedCode: "invalid_new_status" },
    { label: "array new_status", patch: { new_status: ["verified"] }, expectedCode: "invalid_new_status" },
    { label: "omitted reason", patch: { __omit_reason__: true }, expectedCode: "invalid_reason" },
    { label: "null reason", patch: { reason: null }, expectedCode: "invalid_reason" },
    { label: "numeric reason", patch: { reason: 42 }, expectedCode: "invalid_reason" },
    {
      label: "evidence without colon",
      patch: { evidence_event: "no-colon" },
      expectedCode: "invalid_evidence_event",
    },
    {
      label: "malformed event id",
      patch: { evidence_event: "sess-1:not-an-event" },
      expectedCode: "invalid_evidence_event",
    },
    {
      label: "zero sequence event id",
      patch: { evidence_event: "sess-1:evt_000000" },
      expectedCode: "invalid_evidence_event",
    },
    {
      label: "traversal session in evidence",
      patch: { evidence_event: "../sess:evt_000001" },
      expectedCode: "invalid_evidence_event",
    },
    { label: "empty evidence", patch: { evidence_event: "" }, expectedCode: "invalid_evidence_event" },
    { label: "null evidence", patch: { evidence_event: null }, expectedCode: "invalid_evidence_event" },
    {
      label: "missing evidence event",
      patch: { evidence_event: "sess-1:evt_999999" },
      expectedCode: "unknown_evidence_event",
    },
    { label: "duplicate note target", patch: {}, rawEntry: "duplicate", expectedCode: "duplicate_note" },
    { label: "non-object entry", patch: {}, rawEntry: "not-a-dict", expectedCode: "invalid_entry" },
  ];

  for (const testCase of invalidCases) {
    it(`rejects ${testCase.label} with ${testCase.expectedCode} and zero writes`, async (t) => {
      const { store, transcripts, notes } = makeStores(makeTempDir(t));
      const evt = transcripts.append("sess-1", "user", "message", "West entrance confirmed");
      const evidence = `sess-1:${evt.id}`;
      const noteA = notes.create({
        body: "PokeCenter is on the east side",
        sessionId: "sess-1",
        sourceEvents: [evidence],
      });
      const noteB = notes.create({
        body: "Second wrong note: east side",
        sessionId: "sess-1",
        sourceEvents: [evidence],
      });
      const stale = notes.create({
        body: "Archived east side note",
        sessionId: "sess-1",
        status: "stale",
      });
      const before = snapshotNotes(store);

      const badEntry = validCorrection(noteA.id, evidence, testCase.patch);
      if (testCase.patch.__stale__) {
        badEntry.note_id = stale.id;
      }
      if (testCase.patch.__omit_reason__) {
        delete badEntry.reason;
      }

      let corrections: unknown[];
      if (testCase.rawEntry === "duplicate") {
        corrections = [
          validCorrection(noteB.id, evidence),
          badEntry,
          validCorrection(noteA.id, evidence, { new_body: "Another body" }),
        ];
      } else if (testCase.rawEntry === "not-a-dict") {
        corrections = [validCorrection(noteB.id, evidence), "not-a-dict"];
      } else {
        corrections = [validCorrection(noteB.id, evidence), badEntry];
      }

      const dreamer = scriptedAudit(() => ({ corrections }));
      await assert.rejects(auditNotes(store, dreamer), (err: unknown) => {
        assert.ok(err instanceof AuditValidationError);
        const codes = new Set(err.errors.map((error) => error.code));
        assert.ok(codes.has(testCase.expectedCode), `expected ${testCase.expectedCode} in ${[...codes]}`);
        for (const error of err.errors) {
          assert.deepEqual(Object.keys(error).sort(), ["code", "field", "index", "message", "note_id"]);
        }
        const dict = err.toDict();
        assert.equal(dict.error, "audit_validation_failed");
        assert.equal(dict.count, err.errors.length);
        assert.ok(JSON.stringify(dict).includes("audit_validation_failed"));
        return true;
      });

      assert.deepEqual(snapshotNotes(store), before);
    });
  }

  it("reports every invalid entry in a batch without applying valid ones", async (t) => {
    const { store, transcripts, notes } = makeStores(makeTempDir(t));
    const evt = transcripts.append("sess-1", "user", "message", "West entrance confirmed");
    const evidence = `sess-1:${evt.id}`;
    const noteA = notes.create({ body: "East claim A", sessionId: "sess-1" });
    const noteB = notes.create({ body: "East claim B", sessionId: "sess-1" });
    const before = snapshotNotes(store);

    const dreamer = scriptedAudit(() => ({
      corrections: [
        validCorrection(noteA.id, evidence),
        validCorrection("note-20990101-ffffff", evidence),
        validCorrection(noteB.id, "sess-1:evt_999999", { new_body: "" }),
      ],
    }));

    await assert.rejects(auditNotes(store, dreamer), (err: unknown) => {
      assert.ok(err instanceof AuditValidationError);
      assert.deepEqual(
        new Set(err.errors.map((error) => error.code)),
        new Set(["unknown_note", "unknown_evidence_event", "invalid_new_body"]),
      );
      return true;
    });
    assert.deepEqual(snapshotNotes(store), before);
  });

  for (const badCorrections of [null, "bad", {}, 123, true]) {
    it(`rejects non-list corrections ${JSON.stringify(badCorrections)} without writes`, async (t) => {
      const { store, notes } = makeStores(makeTempDir(t));
      notes.create({ body: "PokeCenter is on the east side", sessionId: "sess-1" });
      const before = snapshotNotes(store);
      const dreamer = scriptedAudit(() => ({ corrections: badCorrections }));

      await assert.rejects(auditNotes(store, dreamer), (err: unknown) => {
        assert.ok(err instanceof AuditValidationError);
        assert.equal(err.errors[0].code, "invalid_schema");
        assert.equal(err.errors[0].index, -1);
        return true;
      });
      assert.deepEqual(snapshotNotes(store), before);
    });
  }

  for (const badResponse of [null, [], "text", 42]) {
    it(`rejects non-object dreamer response ${JSON.stringify(badResponse)}`, async (t) => {
      const { store, notes } = makeStores(makeTempDir(t));
      notes.create({ body: "PokeCenter is on the east side", sessionId: "sess-1" });
      const before = snapshotNotes(store);
      const dreamer = {
        completeJson: async () => badResponse,
      } as unknown as Dreamer;

      await assert.rejects(auditNotes(store, dreamer), (err: unknown) => {
        assert.ok(err instanceof AuditValidationError);
        assert.equal(err.errors[0].code, "invalid_response");
        return true;
      });
      assert.deepEqual(snapshotNotes(store), before);
    });
  }
});

describe("deterministic ScriptedDreamer audit rules", () => {
  it("repairs Mt. Moon east -> west from metadata.correction and is a no-op on repeat pass", async (t) => {
    const { store, transcripts, notes } = makeStores(makeTempDir(t));
    const evtExit = transcripts.append(
      "mt-moon-1",
      "assistant",
      "message",
      "Walking out of the PokeCenter at the WEST entrance of Mt. Moon",
    );
    const wrongNote = notes.create({
      body: "PokeCenter is on the east side of Mt. Moon",
      sessionId: "mt-moon-1",
      sourceEvents: [`mt-moon-1:${evtExit.id}`],
      tags: ["mt-moon", "route"],
    });
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      transcripts.append(
        "mt-moon-1",
        "tool",
        "tool_result",
        `Tried to go back east and hit the one-way ledge (${attempt}/3)`,
      );
    }
    const evtTruth = transcripts.append(
      "mt-moon-1",
      "system",
      "feedback",
      "Ground truth: the PokeCenter is at the WEST entrance of Mt. Moon",
      {
        correction: {
          contains: "east side",
          replace_with: "west side",
          reason: "Walked out at the WEST entrance; one-way ledges blocked return",
        },
      },
    );
    const truthRef = `mt-moon-1:${evtTruth.id}`;

    const dreamer = new ScriptedDreamer();
    assert.equal(dreamer.hasCustomHandler("audit"), false);

    const result = await auditNotes(store, dreamer);

    assert.equal(result.checked, 1);
    assert.equal(result.corrected, 1);
    assert.deepEqual(result.items, [
      {
        note_id: wrongNote.id,
        old_body: "PokeCenter is on the east side of Mt. Moon",
        new_body: "PokeCenter is on the west side of Mt. Moon",
        old_status: "unverified",
        new_status: "verified",
        reason: "Walked out at the WEST entrance; one-way ledges blocked return",
        evidence_event: truthRef,
      },
    ]);

    const repaired = notes.get(wrongNote.id);
    assert.equal(repaired.body, "PokeCenter is on the west side of Mt. Moon");
    assert.ok(!repaired.body.includes("east side"));
    assert.equal(repaired.status, "verified");
    assert.deepEqual(repaired.source_events, [`mt-moon-1:${evtExit.id}`, truthRef]);

    const beforeSecondPass = snapshotNotes(store);
    const secondPass = await auditNotes(store, dreamer);
    assert.deepEqual(secondPass.toDict(), { checked: 1, corrected: 0, items: [] });
    assert.deepEqual(snapshotNotes(store), beforeSecondPass);
  });

  const textCases: Array<[string, string, string]> = [
    [
      "Correction: east side -> west side",
      "PokeCenter is on the east side.",
      "PokeCenter is on the west side.",
    ],
    [
      "Correction: PokeCenter is on the east side -> PokeCenter is on the west side",
      "PokeCenter is on the east side",
      "PokeCenter is on the west side",
    ],
    [
      'Checked the map. correction: "east side" -> "west side".',
      "PokeCenter is on the east side.",
      "PokeCenter is on the west side.",
    ],
    [
      "Correction: East Side -> west side",
      "PokeCenter is on the east side",
      "PokeCenter is on the west side",
    ],
    [
      "Correction: `east entrance` -> `west entrance`",
      "Use the east entrance of Mt. Moon",
      "Use the west entrance of Mt. Moon",
    ],
  ];

  for (const [content, originalBody, expectedBody] of textCases) {
    it(`repairs explicit correction text ${JSON.stringify(content)}`, async (t) => {
      const { store, transcripts, notes } = makeStores(makeTempDir(t));
      const evt = transcripts.append("sess-1", "system", "feedback", content);
      const note = notes.create({
        body: originalBody,
        sessionId: "sess-1",
        sourceEvents: [`sess-1:${evt.id}`],
      });

      const result = await auditNotes(store, new ScriptedDreamer());

      assert.equal(result.corrected, 1);
      const repaired = notes.get(note.id);
      assert.equal(repaired.body, expectedBody);
      assert.equal(repaired.status, "verified");
      assert.deepEqual(repaired.source_events, [`sess-1:${evt.id}`]);
      assert.equal(result.items[0].evidence_event, `sess-1:${evt.id}`);
      assert.ok(result.items[0].reason);
    });
  }

  it("repairs notes from uncited post-note events in the same session only", async (t) => {
    const { store, transcripts, notes } = makeStores(makeTempDir(t));
    transcripts.append(
      "sess-1",
      "assistant",
      "message",
      "Walking out of the PokeCenter at the WEST entrance",
    );
    const lateCited = notes.create({
      body: "PokeCenter is on the east side",
      sessionId: "sess-1",
      sourceEvents: [],
    });
    const uncited = notes.create({ body: "Use the east entrance", sessionId: "sess-1" });
    transcripts.append("sess-1", "tool", "tool_result", "Hit one-way ledge");
    const evtTruth = transcripts.append(
      "sess-1",
      "system",
      "feedback",
      "Ground truth recorded after the notes were written",
      {
        correction: {
          contains: "east",
          replace_with: "west",
          reason: "Later session transcript proves west",
        },
      },
    );
    transcripts.append("other-session", "assistant", "message", "Unrelated session");
    const truthRef = `sess-1:${evtTruth.id}`;

    let captured: AuditPayload | undefined;
    const dreamer = new ScriptedDreamer();
    const baseHandler = dreamer.defaultHandler("audit");
    assert.ok(baseHandler);
    dreamer.handlers.audit = (payload) => {
      captured = payload as unknown as AuditPayload;
      return baseHandler(payload);
    };

    const result = await auditNotes(store, dreamer);

    assert.ok(captured);
    assert.deepEqual(Object.keys(captured.session_events), ["sess-1"]);
    assert.equal(result.checked, 2);
    assert.equal(result.corrected, 2);
    assert.deepEqual(new Set(result.items.map((item) => item.note_id)), new Set([lateCited.id, uncited.id]));
    for (const item of result.items) {
      assert.equal(item.evidence_event, truthRef);
      assert.equal(item.new_status, "verified");
    }
    assert.equal(notes.get(lateCited.id).body, "PokeCenter is on the west side");
    assert.deepEqual(notes.get(lateCited.id).source_events, [truthRef]);
    assert.equal(notes.get(uncited.id).body, "Use the west entrance");
    assert.deepEqual(notes.get(uncited.id).source_events, [truthRef]);
  });

  it("skips non-contradicting and stale notes", async (t) => {
    const { store, transcripts, notes } = makeStores(makeTempDir(t));
    const evt = transcripts.append("sess-1", "system", "feedback", "Ground truth", {
      correction: {
        contains: "east side",
        replace_with: "west side",
        reason: "Verified west",
      },
    });
    const ref = `sess-1:${evt.id}`;
    const correct = notes.create({
      body: "PokeCenter is on the west side",
      sessionId: "sess-1",
      sourceEvents: [ref],
    });
    const unrelated = notes.create({
      body: "Brock uses Rock-type Pokemon",
      sessionId: "sess-1",
      sourceEvents: [ref],
    });
    const stale = notes.create({
      body: "PokeCenter is on the east side",
      sessionId: "sess-1",
      sourceEvents: [ref],
      status: "stale",
    });
    const before = snapshotNotes(store);

    const result = await auditNotes(store, new ScriptedDreamer());

    assert.deepEqual(result.toDict(), { checked: 2, corrected: 0, items: [] });
    assert.deepEqual(snapshotNotes(store), before);
    assert.equal(notes.get(correct.id).body, "PokeCenter is on the west side");
    assert.equal(notes.get(unrelated.id).body, "Brock uses Rock-type Pokemon");
    assert.equal(notes.get(stale.id).status, "stale");
  });

  it("uses a fallback reason when metadata.correction omits reason", async (t) => {
    const { store, transcripts, notes } = makeStores(makeTempDir(t));
    const evt = transcripts.append("sess-1", "system", "feedback", "Ground truth", {
      correction: { contains: "east", replace_with: "west", reason: "   " },
    });
    const note = notes.create({
      body: "Go east",
      sessionId: "sess-1",
      sourceEvents: [`sess-1:${evt.id}`],
    });

    const result = await auditNotes(store, new ScriptedDreamer());
    assert.equal(result.corrected, 1);
    assert.equal(result.items[0].reason, `Ground-truth correction in transcript sess-1:${evt.id}`);
    assert.equal(notes.get(note.id).body, "Go west");
  });

  it("treats $ replacement patterns in correction text literally", () => {
    const payload = {
      notes: [
        {
          id: "n1",
          session_id: "sess-1",
          body: "Use alpha token",
          resolved_events: [],
        },
      ],
      session_events: {
        "sess-1": [
          {
            ref: "sess-1:evt_000001",
            resolved: true,
            session_id: "sess-1",
            content: "Correction: alpha -> $&-$1-$$",
          },
        ],
      },
    };
    const exact = deterministicAudit({
      ...payload,
      notes: [{ ...payload.notes[0], body: "Use $&-literal" }],
      session_events: {
        "sess-1": [
          {
            ref: "sess-1:evt_000001",
            resolved: true,
            session_id: "sess-1",
            metadata: { correction: { contains: "$&", replace_with: "$1-$&-$$" } },
          },
        ],
      },
    }) as { corrections: Array<{ new_body: string }> };
    assert.equal(exact.corrections[0].new_body, "Use $1-$&-$$-literal");

    const caseInsensitive = deterministicAudit(payload) as {
      corrections: Array<{ new_body: string }>;
    };
    assert.equal(caseInsensitive.corrections[0].new_body, "Use $&-$1-$$ token");
  });

  it("handles Object.prototype-named session IDs without prototype collisions", async (t) => {
    for (const sessionId of ["constructor", "__proto__"]) {
      const { store, transcripts, notes } = makeStores(makeTempDir(t));
      const evt = transcripts.append(sessionId, "system", "feedback", "Correction: east -> west");
      const note = notes.create({
        body: "Go east",
        sessionId,
        sourceEvents: [`${sessionId}:${evt.id}`],
      });

      let captured: AuditPayload | undefined;
      const dreamer = new ScriptedDreamer();
      const fallback = dreamer.defaultHandler("audit");
      assert.ok(fallback);
      dreamer.handlers.audit = (payload) => {
        captured = payload as unknown as AuditPayload;
        return fallback(payload);
      };

      const result = await auditNotes(store, dreamer);
      assert.equal(result.corrected, 1);
      assert.equal(notes.get(note.id).body, "Go west");
      assert.ok(captured);
      assert.ok(Object.hasOwn(captured.session_events, sessionId));
      assert.equal(captured.session_events[sessionId][0].ref, `${sessionId}:${evt.id}`);
    }

    const inheritedLookup = deterministicAudit({
      notes: [{ id: "n1", session_id: "toString", body: "Go east", resolved_events: [] }],
      session_events: {},
    });
    assert.deepEqual(inheritedLookup, { corrections: [] });
  });

  it("lets a custom audit handler override defaults while other custom stages do not", async (t) => {
    const { store, transcripts, notes } = makeStores(makeTempDir(t));
    const evt = transcripts.append("sess-1", "system", "feedback", "Correction: east side -> west side");
    const note = notes.create({
      body: "PokeCenter is on the east side",
      sessionId: "sess-1",
      sourceEvents: [`sess-1:${evt.id}`],
    });

    const custom = scriptedAudit(() => ({ corrections: [] }));
    const suppressed = await auditNotes(store, custom);
    assert.deepEqual(suppressed.toDict(), { checked: 1, corrected: 0, items: [] });
    assert.equal(notes.get(note.id).body, "PokeCenter is on the east side");

    const otherStage = new ScriptedDreamer({ handlers: { consolidate: () => ({ pages: [] }) } });
    const repaired = await auditNotes(store, otherStage);
    assert.equal(repaired.corrected, 1);
    assert.equal(notes.get(note.id).body, "PokeCenter is on the west side");
  });
});

describe("audit models and input validation", () => {
  it("deterministicAudit validates payload shape", () => {
    assert.throws(() => deterministicAudit([] as unknown as Record<string, unknown>), /payload must be a dict/);
    assert.throws(() => deterministicAudit({ notes: "bad" }), /notes/);
    assert.throws(() => deterministicAudit({ session_events: [] }), /session_events/);
    assert.deepEqual(deterministicAudit({}), { corrections: [] });
  });

  it("AuditResult validates counts and items and returns defensive copies", () => {
    const items = [{ note_id: "n1" }];
    const result = new AuditResult({ checked: 2, corrected: 1, items });
    items[0].note_id = "mutated";
    assert.deepEqual(result.toDict(), { checked: 2, corrected: 1, items: [{ note_id: "n1" }] });

    const invalidOptions = [
      { checked: -1, corrected: 0 },
      { checked: 1, corrected: -1 },
      { checked: true, corrected: 0 },
      { checked: 1.5, corrected: 0 },
      { checked: 1, corrected: 2 },
      { checked: 1, corrected: 0, items: ["bad"] },
    ];
    for (const options of invalidOptions) {
      assert.throws(() => new AuditResult(options as unknown as ConstructorParameters<typeof AuditResult>[0]));
    }
  });

  it("AuditValidationError requires at least one error mapping", () => {
    assert.throws(() => new AuditValidationError([]), /at least one/);
    assert.throws(
      () => new AuditValidationError("bad" as unknown as ConstructorParameters<typeof AuditValidationError>[0]),
      /iterable/,
    );
    assert.throws(
      () => new AuditValidationError([null] as unknown as ConstructorParameters<typeof AuditValidationError>[0]),
      /at least one/,
    );
  });

  it("auditNotes rejects a dreamer without completeJson", async (t) => {
    const { store } = makeStores(makeTempDir(t));
    await assert.rejects(
      auditNotes(store, {} as unknown as Dreamer),
      /completeJson/,
    );
  });

  it("exports NOTE_STATUSES covering every valid audit target status", () => {
    for (const status of ACTIVE_STATUSES) {
      assert.ok((NOTE_STATUSES as readonly string[]).includes(status));
    }
  });
});

describe("Python parity", () => {
  it("matches Python deterministic_audit across metadata, text, and uncited-event payloads", (t) => {
    const python = resolvePython();
    const payloads = [
      {
        notes: [
          {
            id: "n1",
            session_id: "s1",
            body: "PokeCenter is on the east side.",
            resolved_events: [
              { ref: "s1:evt_000001", resolved: true, session_id: "s1", content: "At WEST entrance", metadata: {} },
            ],
          },
        ],
        session_events: {
          s1: [
            { ref: "s1:evt_000001", resolved: true, session_id: "s1", content: "At WEST entrance", metadata: {} },
            {
              ref: "s1:evt_000002",
              resolved: true,
              session_id: "s1",
              content: "Ground truth",
              metadata: { correction: { contains: "east side", replace_with: "west side", reason: "Observed west" } },
            },
          ],
        },
      },
      {
        notes: [
          { id: "n1", session_id: "s1", body: "Take the East Entrance.", resolved_events: [] },
          { id: "n2", session_id: "s1", body: "Already west", resolved_events: [] },
          { id: "n3", session_id: "s2", body: "Use $& token", resolved_events: [] },
        ],
        session_events: {
          s1: [
            {
              ref: "s1:evt_000009",
              resolved: true,
              session_id: "s1",
              content: 'Note. correction: "East Entrance" -> `West Entrance`.',
              metadata: {},
            },
          ],
          s2: [
            {
              ref: "s2:evt_000001",
              resolved: true,
              session_id: "s2",
              content: "Correction: $& -> $1-$$",
              metadata: {},
            },
          ],
        },
      },
    ];

    const script = [
      "import json, sys",
      "from mem.dream_audit import deterministic_audit",
      "payloads = json.load(sys.stdin)",
      "json.dump([deterministic_audit(p) for p in payloads], sys.stdout, ensure_ascii=False)",
    ].join("\n");
    const pyResults = runPythonJson<unknown[]>(python, script, payloads);
    const tsResults = payloads.map((payload) => deterministicAudit(payload));
    assert.deepEqual(tsResults, pyResults);
  });

  it("matches Python audit_notes results and validation error codes on the same store scenario", async (t) => {
    const python = resolvePython();
    const pyRoot = makeTempDir(t);
    const tsRoot = makeTempDir(t);

    const script = [
      "import json, os, sys",
      "from mem.store import MemStore",
      "from mem.notes import NoteStore",
      "from mem.transcripts import TranscriptStore",
      "from mem.llm import ScriptedDreamer",
      "from mem.dream_audit import audit_notes, AuditValidationError",
      "store = MemStore(os.environ['MEM_TEST_ROOT'])",
      "transcripts = TranscriptStore(store)",
      "notes = NoteStore(store)",
      "evt1 = transcripts.append('mt-moon-1', 'assistant', 'message', 'Exited WEST entrance')",
      "wrong = notes.create('PokeCenter is on the east side of Mt. Moon', 'mt-moon-1', source_events=[f'mt-moon-1:{evt1.id}'], note_id='note-20261203-aaaa01')",
      "keep = notes.create('Brock uses Rock-type Pokemon', 'mt-moon-1', status='verified', note_id='note-20261203-bbbb02')",
      "evt2 = transcripts.append('mt-moon-1', 'system', 'feedback', 'Ground truth', metadata={'correction': {'contains': 'east side', 'replace_with': 'west side', 'reason': 'Walked out west'}})",
      "first = audit_notes(store, ScriptedDreamer()).to_dict()",
      "second = audit_notes(store, ScriptedDreamer()).to_dict()",
      "stored = notes.get(wrong.id)",
      "try:",
      "    audit_notes(store, ScriptedDreamer({'audit': lambda p: {'corrections': [",
      "        {'note_id': keep.id, 'new_body': 'ok', 'new_status': 'verified', 'reason': 'r', 'evidence_event': f'mt-moon-1:{evt2.id}'},",
      "        {'note_id': keep.id, 'new_body': '', 'new_status': 'bad', 'evidence_event': 'mt-moon-1:evt_999999'},",
      "    ]}}))",
      "    errors = None",
      "except AuditValidationError as exc:",
      "    errors = exc.to_dict()",
      "json.dump({'first': first, 'second': second, 'body': stored.body, 'status': stored.status, 'sources': stored.source_events, 'errors': errors}, sys.stdout, ensure_ascii=False)",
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

    const { store, transcripts, notes } = makeStores(tsRoot);
    const evt1 = transcripts.append("mt-moon-1", "assistant", "message", "Exited WEST entrance");
    const wrong = notes.create({
      body: "PokeCenter is on the east side of Mt. Moon",
      sessionId: "mt-moon-1",
      sourceEvents: [`mt-moon-1:${evt1.id}`],
      noteId: "note-20261203-aaaa01",
    });
    const keep = notes.create({
      body: "Brock uses Rock-type Pokemon",
      sessionId: "mt-moon-1",
      status: "verified",
      noteId: "note-20261203-bbbb02",
    });
    const evt2 = transcripts.append("mt-moon-1", "system", "feedback", "Ground truth", {
      correction: { contains: "east side", replace_with: "west side", reason: "Walked out west" },
    });

    const first = (await auditNotes(store, new ScriptedDreamer())).toDict();
    const second = (await auditNotes(store, new ScriptedDreamer())).toDict();
    const stored = notes.get(wrong.id);
    let errors: unknown = null;
    try {
      await auditNotes(
        store,
        scriptedAudit(() => ({
          corrections: [
            validCorrection(keep.id, `mt-moon-1:${evt2.id}`, { new_body: "ok", reason: "r" }),
            {
              note_id: keep.id,
              new_body: "",
              new_status: "bad",
              evidence_event: "mt-moon-1:evt_999999",
            },
          ],
        })),
      );
    } catch (err) {
      assert.ok(err instanceof AuditValidationError);
      errors = { ...err.toDict(), errors: err.errors.map((e) => ({ ...e, message: "<msg>" })) };
    }

    const normalizedPy = {
      ...pyOutcome,
      errors:
        pyOutcome.errors === null
          ? null
          : {
              ...(pyOutcome.errors as Record<string, unknown>),
              errors: (pyOutcome.errors as { errors: Record<string, unknown>[] }).errors.map((e) => ({
                ...e,
                message: "<msg>",
              })),
            },
    };
    assert.deepEqual(
      { first, second, body: stored.body, status: stored.status, sources: stored.source_events, errors },
      normalizedPy,
    );
  });
});
