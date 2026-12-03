import { ContextManager, type BudgetUsage } from "./context.js";
import { pyStrip } from "./frontmatter.js";
import type { MemoryNote, TranscriptEvent } from "./models.js";
import { NoteStore } from "./notes.js";
import { getPromptProfile } from "./prompts.js";
import { MemStore } from "./store.js";
import { TranscriptStore } from "./transcripts.js";

export interface SessionStartBundle {
  memory_md: string;
  prompt: string;
  budget: BudgetUsage;
  warnings: string[];
}

export interface RecordNoteOptions {
  body: string;
  sessionId: string;
  sourceEvents?: Iterable<string>;
  tags?: Iterable<string>;
  verified?: boolean;
}

export interface RecordFeedbackOptions {
  sessionId: string;
  content: string;
  correct: boolean;
  noteIds?: Iterable<string>;
}

function typeName(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  return typeof value;
}

function describeValue(value: unknown): string {
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "bigint" || typeof value === "symbol") {
    return String(value);
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return typeName(value);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function coerceNoteIds(noteIds: unknown): string[] {
  if (
    typeof noteIds !== "object" ||
    noteIds === null ||
    ArrayBuffer.isView(noteIds) ||
    isPlainObject(noteIds) ||
    typeof (noteIds as Iterable<unknown>)[Symbol.iterator] !== "function"
  ) {
    throw new Error(`note_ids must be an iterable of note IDs, got ${typeName(noteIds)}`);
  }
  const raw: unknown[] = Array.from(noteIds as Iterable<unknown>);
  for (const noteId of raw) {
    if (typeof noteId !== "string" || !pyStrip(noteId)) {
      throw new Error(`note_ids items must be non-empty strings, got ${describeValue(noteId)}`);
    }
  }
  return Array.from(new Set(raw as string[]));
}

export class SessionCapture {
  readonly store: MemStore;

  constructor(store: MemStore) {
    if (!(store instanceof MemStore)) {
      throw new Error("store must be a MemStore instance");
    }
    this.store = store;
  }

  sessionStart(profile?: string | null): SessionStartBundle {
    const resolvedProfile = profile == null ? this.store.readConfig().prompt_profile : profile;
    const prompt = getPromptProfile(resolvedProfile);

    const context = new ContextManager(this.store);
    const rawMemory = context.load(false);
    const budget = context.measure(rawMemory);
    const warnings: string[] = [];
    let memoryMd = rawMemory;
    if (!budget.within_budget) {
      memoryMd = "";
      const reasons: string[] = [];
      const config = this.store.readConfig();
      if (!budget.within_lines) {
        reasons.push(`lines ${budget.lines} > max_context_lines ${config.max_context_lines}`);
      }
      if (!budget.within_bytes) {
        reasons.push(`bytes ${budget.bytes} > max_context_bytes ${config.max_context_bytes}`);
      }
      warnings.push(
        `MEMORY.md exceeds context budget (${reasons.join("; ")}); omitted from session start without truncation. Run 'mem dream' to consolidate.`,
      );
    }

    return {
      memory_md: memoryMd,
      prompt,
      budget,
      warnings,
    };
  }

  recordEvent(
    sessionId: string,
    role: string,
    kind: string,
    content: string,
    metadata?: Record<string, unknown> | null,
  ): TranscriptEvent {
    return new TranscriptStore(this.store).append(sessionId, role, kind, content, metadata);
  }

  recordNote(options: RecordNoteOptions): MemoryNote;
  recordNote(
    body: string,
    sessionId: string,
    sourceEvents?: Iterable<string>,
    tags?: Iterable<string>,
    verified?: boolean,
  ): MemoryNote;
  recordNote(
    bodyOrOptions: string | RecordNoteOptions,
    sessionId?: string,
    sourceEvents: Iterable<string> = [],
    tags: Iterable<string> = [],
    verified = false,
  ): MemoryNote {
    let body: unknown;
    let sid: unknown;
    let sources: unknown;
    let noteTags: unknown;
    let isVerified: unknown;
    if (typeof bodyOrOptions === "string") {
      body = bodyOrOptions;
      sid = sessionId;
      sources = sourceEvents;
      noteTags = tags;
      isVerified = verified;
    } else if (isPlainObject(bodyOrOptions)) {
      body = bodyOrOptions.body;
      sid = bodyOrOptions.sessionId;
      sources = bodyOrOptions.sourceEvents === undefined ? [] : bodyOrOptions.sourceEvents;
      noteTags = bodyOrOptions.tags === undefined ? [] : bodyOrOptions.tags;
      isVerified = bodyOrOptions.verified === undefined ? false : bodyOrOptions.verified;
    } else {
      throw new Error(`body must be a str, got ${typeName(bodyOrOptions)}`);
    }
    if (typeof isVerified !== "boolean") {
      throw new Error(`verified must be a bool, got ${typeName(isVerified)}`);
    }
    return new NoteStore(this.store).create({
      body: body as string,
      sessionId: sid as string,
      sourceEvents: sources as Iterable<string>,
      tags: noteTags as Iterable<string>,
      status: isVerified ? "verified" : "unverified",
    });
  }

  recordFeedback(options: RecordFeedbackOptions): TranscriptEvent;
  recordFeedback(
    sessionId: string,
    content: string,
    correct: boolean,
    noteIds?: Iterable<string>,
  ): TranscriptEvent;
  recordFeedback(
    sessionIdOrOptions: string | RecordFeedbackOptions,
    content?: string,
    correct?: boolean,
    noteIds: Iterable<string> = [],
  ): TranscriptEvent {
    let sid: unknown;
    let text: unknown;
    let isCorrect: unknown;
    let ids: unknown;
    if (typeof sessionIdOrOptions === "string") {
      sid = sessionIdOrOptions;
      text = content;
      isCorrect = correct;
      ids = noteIds;
    } else if (isPlainObject(sessionIdOrOptions)) {
      sid = sessionIdOrOptions.sessionId;
      text = sessionIdOrOptions.content;
      isCorrect = sessionIdOrOptions.correct;
      ids = sessionIdOrOptions.noteIds === undefined ? [] : sessionIdOrOptions.noteIds;
    } else {
      throw new Error("session_id must be a non-empty string");
    }
    if (typeof isCorrect !== "boolean") {
      throw new Error(`correct must be a bool, got ${typeName(isCorrect)}`);
    }
    const uniqueNoteIds = coerceNoteIds(ids);

    const notes = new NoteStore(this.store);
    const citedNotes = uniqueNoteIds.map((noteId) => notes.get(noteId));

    const event = new TranscriptStore(this.store).append(
      sid as string,
      "user",
      "feedback",
      text as string,
      {
        correct: isCorrect,
        note_ids: uniqueNoteIds,
      },
    );
    const eventRef = `${event.session_id}:${event.id}`;
    const newStatus = isCorrect ? "verified" : "stale";
    for (const note of citedNotes) {
      const sources = [...note.source_events];
      if (!sources.includes(eventRef)) {
        sources.push(eventRef);
      }
      notes.update(note.id, { status: newStatus, sourceEvents: sources });
    }
    return event;
  }
}
