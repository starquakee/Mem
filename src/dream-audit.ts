import { pyStrip } from "./frontmatter.js";
import { ScriptedDreamer, type Dreamer } from "./llm/index.js";
import { describeValue, isPlainObject, typeName } from "./llm/base.js";
import { NOTE_STATUSES, type MemoryNote, type NoteStatus, type TranscriptEvent } from "./models.js";
import { NoteError, NoteNotFoundError, NoteStore } from "./notes.js";
import type { MemStore } from "./store.js";
import { EventNotFoundError, TranscriptError, TranscriptStore } from "./transcripts.js";

export const ACTIVE_STATUSES: ReadonlySet<NoteStatus> = new Set<NoteStatus>([
  "unverified",
  "verified",
]);

export const AUDIT_INSTRUCTIONS =
  "Audit each active note against its resolved_events and session_events transcript " +
  'ground truth. Return {"corrections": [{"note_id", "new_body", "new_status", "reason", ' +
  '"evidence_event"}]}. Correct contradictions using transcript evidence, set ' +
  "new_status to verified (confirmed or corrected), stale (obsolete), or unverified, " +
  "and cite an existing <session_id>:<event_id> ref in evidence_event. " +
  "Return an empty corrections list when every note is accurate.";
export const AUDIT_EVENT_CONTENT_MAX_CHARS = 2000;
export const AUDIT_CITED_EVENT_CONTEXT = 5;
export const AUDIT_RECENT_EVENTS_PER_SESSION = 40;

export interface AuditItem extends Record<string, unknown> {
  note_id: string;
  old_body: string;
  new_body: string;
  old_status: NoteStatus;
  new_status: NoteStatus;
  reason: string;
  evidence_event: string;
}

export interface AuditResultOptions {
  checked: number;
  corrected: number;
  items?: Record<string, unknown>[];
}

export interface AuditResultDict {
  checked: number;
  corrected: number;
  items: Record<string, unknown>[];
}

export interface AuditError {
  index: number;
  note_id: string | null;
  field: string | null;
  code: string;
  message: string;
}

export interface AuditValidationErrorDict {
  error: "audit_validation_failed";
  count: number;
  errors: AuditError[];
}

export interface AuditPayloadEvent extends Record<string, unknown> {
  ref: string;
  resolved: boolean;
  content: string | null;
  metadata: Record<string, unknown>;
}

export interface AuditPayloadNote extends Record<string, unknown> {
  id: string;
  session_id: string;
  body: string;
  status: NoteStatus;
  tags: string[];
  use_count: number;
  created_at: string;
  updated_at: string;
  source_events: string[];
  resolved_events: AuditPayloadEvent[];
}

export interface AuditPayload extends Record<string, unknown> {
  instructions: string;
  notes: AuditPayloadNote[];
  session_events: Record<string, AuditPayloadEvent[]>;
}

export interface ProposedCorrectionFields {
  new_body: string;
  new_status: NoteStatus;
  reason: string;
  evidence_event: string;
}

export interface ProposedCorrection extends ProposedCorrectionFields {
  note_id: string;
}

interface ValidatedCorrection {
  note: MemoryNote;
  new_body: string;
  new_status: NoteStatus;
  reason: string;
  evidence_event: string;
}

const CORRECTION_TEXT_RE = /\bCorrection:[ \t]*([^\n]+?)[ \t]*->[ \t]*([^\r\n]+)/gi;
const QUOTE_CHARS: ReadonlySet<string> = new Set(['"', "'", "`"]);
const REGEXP_SPECIAL_RE = /[.*+?^${}()|[\]\\]/g;

export class AuditResult {
  readonly checked: number;
  readonly corrected: number;
  readonly items: Record<string, unknown>[];

  constructor(options: AuditResultOptions) {
    if (!isPlainObject(options)) {
      throw new Error(`AuditResult options must be a mapping, got ${typeName(options)}`);
    }
    for (const name of ["checked", "corrected"] as const) {
      const value: unknown = options[name];
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
        throw new Error(`${name} must be a non-negative int, got ${describeValue(value)}`);
      }
    }
    const items: unknown = options.items === undefined ? [] : options.items;
    if (options.corrected > options.checked) {
      throw new Error(
        `corrected (${options.corrected}) cannot exceed checked (${options.checked})`,
      );
    }
    if (!Array.isArray(items) || items.some((item) => !isPlainObject(item))) {
      throw new Error("items must be a list of dicts");
    }
    this.checked = options.checked;
    this.corrected = options.corrected;
    this.items = items.map((item) => ({ ...item }));
  }

  toDict(): AuditResultDict {
    return {
      checked: this.checked,
      corrected: this.corrected,
      items: this.items.map((item) => ({ ...item })),
    };
  }
}

export class AuditValidationError extends Error {
  readonly errors: AuditError[];

  constructor(errors: Iterable<AuditError>) {
    if (
      typeof errors === "string" ||
      errors === null ||
      errors === undefined ||
      isPlainObject(errors) ||
      typeof (errors as Iterable<unknown>)[Symbol.iterator] !== "function"
    ) {
      throw new Error("errors must be an iterable of error mappings");
    }
    const collected: AuditError[] = [...errors];
    if (collected.length === 0 || collected.some((error) => !isPlainObject(error))) {
      throw new Error("AuditValidationError requires at least one error mapping");
    }
    const copied = collected.map((error) => ({ ...error }));
    const summary = copied
      .map((error) => `[${error.index}] ${error.code}: ${error.message}`)
      .join("; ");
    super(`Audit validation failed (${copied.length} error(s)): ${summary}`);
    this.name = "AuditValidationError";
    this.errors = copied;
  }

  toDict(): AuditValidationErrorDict {
    return {
      error: "audit_validation_failed",
      count: this.errors.length,
      errors: this.errors.map((error) => ({ ...error })),
    };
  }
}

function makeError(
  index: number,
  noteId: string | null,
  field: string | null,
  code: string,
  message: string,
): AuditError {
  return {
    index,
    note_id: noteId,
    field,
    code,
    message,
  };
}

function compareCodePoints(a: string, b: string): number {
  const iterA = a[Symbol.iterator]();
  const iterB = b[Symbol.iterator]();
  for (;;) {
    const nextA = iterA.next();
    const nextB = iterB.next();
    if (nextA.done === true && nextB.done === true) {
      return 0;
    }
    if (nextA.done === true) {
      return -1;
    }
    if (nextB.done === true) {
      return 1;
    }
    const cpA = nextA.value.codePointAt(0) ?? 0;
    const cpB = nextB.value.codePointAt(0) ?? 0;
    if (cpA !== cpB) {
      return cpA - cpB;
    }
  }
}

function truncateCodePoints(text: string, maxChars: number): string {
  const chars = Array.from(text);
  return chars.length <= maxChars ? text : chars.slice(0, maxChars).join("");
}

function serializeEventForPayload(
  event: TranscriptEvent,
  ref: string,
  maxContentChars?: number,
): AuditPayloadEvent {
  return {
    ref,
    resolved: true,
    id: event.id,
    session_id: event.session_id,
    seq: event.seq,
    timestamp: event.timestamp,
    role: event.role,
    kind: event.kind,
    content:
      maxContentChars === undefined
        ? event.content
        : truncateCodePoints(event.content, maxContentChars),
    metadata: { ...event.metadata },
  };
}

function resolveSourceEvent(
  transcripts: TranscriptStore,
  ref: string,
  maxContentChars?: number,
): AuditPayloadEvent {
  try {
    const event = transcripts.getEvent(ref);
    return serializeEventForPayload(event, ref, maxContentChars);
  } catch (err) {
    if (err instanceof TranscriptError) {
      return {
        ref,
        resolved: false,
        error: err.message,
        content: null,
        metadata: {},
      };
    }
    throw err;
  }
}

function noteToPayload(
  note: MemoryNote,
  transcripts: TranscriptStore,
  maxContentChars?: number,
): AuditPayloadNote {
  return {
    id: note.id,
    session_id: note.session_id,
    body: note.body,
    status: note.status,
    tags: [...note.tags],
    use_count: note.use_count,
    created_at: note.created_at,
    updated_at: note.updated_at,
    source_events: [...note.source_events],
    resolved_events: note.source_events.map((ref) =>
      resolveSourceEvent(transcripts, ref, maxContentChars),
    ),
  };
}

function selectAuditSessionEvents(
  sessionId: string,
  events: readonly TranscriptEvent[],
  citedRefs: ReadonlySet<string>,
): TranscriptEvent[] {
  const included = new Set<number>();
  const recentStart = Math.max(0, events.length - AUDIT_RECENT_EVENTS_PER_SESSION);
  for (let index = recentStart; index < events.length; index += 1) {
    included.add(index);
  }
  for (let index = 0; index < events.length; index += 1) {
    if (!citedRefs.has(`${sessionId}:${events[index].id}`)) {
      continue;
    }
    const start = Math.max(0, index - AUDIT_CITED_EVENT_CONTEXT);
    const end = Math.min(events.length - 1, index + AUDIT_CITED_EVENT_CONTEXT);
    for (let cursor = start; cursor <= end; cursor += 1) {
      included.add(cursor);
    }
  }
  return [...included].sort((a, b) => a - b).map((index) => events[index]);
}

function collectSessionEvents(
  transcripts: TranscriptStore,
  activeNotes: Iterable<MemoryNote>,
  compact: boolean,
): Record<string, AuditPayloadEvent[]> {
  const sessionIds = new Set<string>();
  const citedRefs = new Set<string>();
  for (const note of activeNotes) {
    sessionIds.add(note.session_id);
    for (const ref of note.source_events) {
      citedRefs.add(ref);
      const sepIndex = ref.lastIndexOf(":");
      if (sepIndex > 0) {
        sessionIds.add(ref.slice(0, sepIndex));
      }
    }
  }

  const eventsBySession: Record<string, AuditPayloadEvent[]> = Object.create(null) as Record<
    string,
    AuditPayloadEvent[]
  >;
  for (const sessionId of [...sessionIds].sort(compareCodePoints)) {
    let events: TranscriptEvent[];
    try {
      events = transcripts.readSession(sessionId);
    } catch (err) {
      if (err instanceof TranscriptError) {
        continue;
      }
      throw err;
    }
    const selected = compact ? selectAuditSessionEvents(sessionId, events, citedRefs) : events;
    eventsBySession[sessionId] = selected.map((event) =>
      serializeEventForPayload(
        event,
        `${sessionId}:${event.id}`,
        compact ? AUDIT_EVENT_CONTENT_MAX_CHARS : undefined,
      ),
    );
  }
  return { ...eventsBySession };
}

function cleanCorrectionPhrase(raw: string): string {
  let phrase = pyStrip(raw);
  if (phrase.length >= 2 && phrase[0] === phrase[phrase.length - 1] && QUOTE_CHARS.has(phrase[0])) {
    phrase = pyStrip(phrase.slice(1, -1));
  }
  if (phrase.length > 1 && phrase.endsWith(".") && !phrase.endsWith("..")) {
    phrase = pyStrip(phrase.slice(0, -1));
  }
  if (phrase.length >= 2 && phrase[0] === phrase[phrase.length - 1] && QUOTE_CHARS.has(phrase[0])) {
    phrase = pyStrip(phrase.slice(1, -1));
  }
  return phrase;
}

function replaceContradiction(body: string, oldText: string, newText: string): string | null {
  if (!oldText || oldText === newText) {
    return null;
  }
  if (body.includes(oldText)) {
    return body.split(oldText).join(newText);
  }
  const pattern = new RegExp(oldText.replace(REGEXP_SPECIAL_RE, "\\$&"), "gi");
  if (!pattern.test(body)) {
    return null;
  }
  return body.replace(pattern, () => newText);
}

function correctionFromEvent(
  body: string,
  event: Record<string, unknown>,
): ProposedCorrectionFields | null {
  const ref = event.ref;
  if (typeof ref !== "string" || !ref) {
    return null;
  }

  const metadata = event.metadata;
  if (isPlainObject(metadata)) {
    const rule = metadata.correction;
    if (isPlainObject(rule)) {
      const contains = rule.contains;
      const replaceWith = rule.replace_with;
      const reason = rule.reason;
      if (
        typeof contains === "string" &&
        Boolean(contains) &&
        typeof replaceWith === "string"
      ) {
        const newBody = replaceContradiction(body, contains, replaceWith);
        if (newBody !== null && pyStrip(newBody)) {
          const cleanReason =
            typeof reason === "string" && pyStrip(reason)
              ? pyStrip(reason)
              : `Ground-truth correction in transcript ${ref}`;
          return {
            new_body: newBody,
            new_status: "verified",
            reason: cleanReason,
            evidence_event: ref,
          };
        }
      }
    }
  }

  const content = event.content;
  if (typeof content === "string") {
    for (const match of content.matchAll(CORRECTION_TEXT_RE)) {
      const oldText = cleanCorrectionPhrase(match[1]);
      const newText = cleanCorrectionPhrase(match[2]);
      if (!oldText || !newText) {
        continue;
      }
      const newBody = replaceContradiction(body, oldText, newText);
      if (newBody !== null && pyStrip(newBody)) {
        return {
          new_body: newBody,
          new_status: "verified",
          reason: `Transcript correction '${oldText}' -> '${newText}' in ${ref}`,
          evidence_event: ref,
        };
      }
    }
  }
  return null;
}

function candidateEvents(
  note: Record<string, unknown>,
  sessionEvents: Record<string, unknown>,
): Record<string, unknown>[] {
  const candidates: Record<string, unknown>[] = [];
  const seenRefs = new Set<string>();
  const sessionIds: string[] = [];

  const noteSession = note.session_id;
  if (typeof noteSession === "string" && noteSession) {
    sessionIds.push(noteSession);
  }

  const resolved = note.resolved_events === undefined ? [] : note.resolved_events;
  if (Array.isArray(resolved)) {
    for (const event of resolved) {
      if (!isPlainObject(event) || event.resolved === false) {
        continue;
      }
      const ref = event.ref;
      if (typeof ref === "string") {
        if (seenRefs.has(ref)) {
          continue;
        }
        seenRefs.add(ref);
      }
      candidates.push(event);
      const eventSession = event.session_id;
      if (typeof eventSession === "string" && !sessionIds.includes(eventSession)) {
        sessionIds.push(eventSession);
      }
    }
  }

  for (const sessionId of sessionIds) {
    const events: unknown = Object.hasOwn(sessionEvents, sessionId)
      ? sessionEvents[sessionId]
      : [];
    if (!Array.isArray(events)) {
      continue;
    }
    for (const event of events) {
      if (!isPlainObject(event)) {
        continue;
      }
      const ref = event.ref;
      if (typeof ref === "string") {
        if (seenRefs.has(ref)) {
          continue;
        }
        seenRefs.add(ref);
      }
      candidates.push(event);
    }
  }
  return candidates;
}

export function deterministicAudit(payload: Record<string, unknown>): Record<string, unknown> {
  if (!isPlainObject(payload)) {
    throw new Error(`payload must be a dict, got ${typeName(payload)}`);
  }
  const rawNotes: unknown = payload.notes === undefined ? [] : payload.notes;
  if (!Array.isArray(rawNotes)) {
    throw new Error(`payload 'notes' must be a list, got ${typeName(rawNotes)}`);
  }
  const rawSessions: unknown =
    payload.session_events === undefined ? {} : payload.session_events;
  if (!isPlainObject(rawSessions)) {
    throw new Error(
      `payload 'session_events' must be a mapping, got ${typeName(rawSessions)}`,
    );
  }

  const corrections: ProposedCorrection[] = [];
  for (const note of rawNotes) {
    if (!isPlainObject(note)) {
      continue;
    }
    const noteId = note.id;
    const body = note.body;
    if (typeof noteId !== "string" || typeof body !== "string") {
      continue;
    }
    for (const event of candidateEvents(note, rawSessions)) {
      const proposed = correctionFromEvent(body, event);
      if (proposed !== null) {
        corrections.push({ note_id: noteId, ...proposed });
        break;
      }
    }
  }
  return { corrections };
}

function validateCorrections(
  response: Record<string, unknown>,
  notes: NoteStore,
  transcripts: TranscriptStore,
  activeNotes: ReadonlyMap<string, MemoryNote>,
): ValidatedCorrection[] {
  const rawCorrections: unknown =
    response.corrections === undefined ? [] : response.corrections;
  if (!Array.isArray(rawCorrections)) {
    throw new AuditValidationError([
      makeError(
        -1,
        null,
        "corrections",
        "invalid_schema",
        `'corrections' must be a list, got ${typeName(rawCorrections)}`,
      ),
    ]);
  }

  const errors: AuditError[] = [];
  const validated: ValidatedCorrection[] = [];
  const seenNoteIds = new Set<string>();

  for (let index = 0; index < rawCorrections.length; index += 1) {
    const entry: unknown = rawCorrections[index];
    if (!isPlainObject(entry)) {
      errors.push(
        makeError(
          index,
          null,
          null,
          "invalid_entry",
          `Correction entry must be an object, got ${typeName(entry)}`,
        ),
      );
      continue;
    }

    const rawNoteId: unknown = entry.note_id;
    const noteId = typeof rawNoteId === "string" ? rawNoteId : null;
    let note: MemoryNote | null = null;
    let noteValid = true;

    if (noteId === null || !pyStrip(noteId)) {
      errors.push(
        makeError(
          index,
          noteId,
          "note_id",
          "invalid_note_id",
          `note_id must be a non-empty string, got ${describeValue(rawNoteId)}`,
        ),
      );
      noteValid = false;
    } else {
      try {
        note = notes.get(noteId);
      } catch (err) {
        if (err instanceof NoteNotFoundError) {
          errors.push(
            makeError(
              index,
              noteId,
              "note_id",
              "unknown_note",
              `Note not found: ${describeValue(noteId)}`,
            ),
          );
          noteValid = false;
        } else if (err instanceof NoteError) {
          errors.push(makeError(index, noteId, "note_id", "invalid_note_id", err.message));
          noteValid = false;
        } else {
          throw err;
        }
      }
    }

    if (noteValid && note !== null) {
      if (!activeNotes.has(note.id) || !ACTIVE_STATUSES.has(note.status)) {
        errors.push(
          makeError(
            index,
            note.id,
            "note_id",
            "inactive_note",
            `Note ${describeValue(note.id)} has status ${describeValue(note.status)}; only active notes ` +
              `(${JSON.stringify([...ACTIVE_STATUSES].sort())}) can be audited`,
          ),
        );
        noteValid = false;
      } else if (seenNoteIds.has(note.id)) {
        errors.push(
          makeError(
            index,
            note.id,
            "note_id",
            "duplicate_note",
            `Multiple corrections target note ${describeValue(note.id)} in one audit batch`,
          ),
        );
        noteValid = false;
      } else {
        seenNoteIds.add(note.id);
      }
    }

    const rawBody: unknown = entry.new_body;
    const bodyValid = typeof rawBody === "string" && Boolean(pyStrip(rawBody));
    if (!bodyValid) {
      errors.push(
        makeError(index, noteId, "new_body", "invalid_new_body", "new_body must be a non-empty string"),
      );
    }

    const rawStatus: unknown = entry.new_status;
    const statusValid =
      typeof rawStatus === "string" && (NOTE_STATUSES as readonly string[]).includes(rawStatus);
    if (!statusValid) {
      errors.push(
        makeError(
          index,
          noteId,
          "new_status",
          "invalid_new_status",
          `Invalid new_status ${describeValue(rawStatus)}; expected one of ${JSON.stringify([...NOTE_STATUSES].sort())}`,
        ),
      );
    }

    const reasonPresent = Object.hasOwn(entry, "reason");
    const rawReason: unknown = entry.reason;
    const reasonValid = reasonPresent && typeof rawReason === "string";
    if (!reasonValid) {
      errors.push(
        makeError(
          index,
          noteId,
          "reason",
          "invalid_reason",
          "reason is required and must be a string",
        ),
      );
    }

    const rawEvidence: unknown = entry.evidence_event;
    let evidenceValid = false;
    if (typeof rawEvidence !== "string" || !pyStrip(rawEvidence)) {
      errors.push(
        makeError(
          index,
          noteId,
          "evidence_event",
          "invalid_evidence_event",
          "evidence_event must be a non-empty '<session_id>:<event_id>' string, " +
            `got ${describeValue(rawEvidence)}`,
        ),
      );
    } else {
      try {
        transcripts.getEvent(rawEvidence);
        evidenceValid = true;
      } catch (err) {
        if (err instanceof EventNotFoundError) {
          errors.push(
            makeError(
              index,
              noteId,
              "evidence_event",
              "unknown_evidence_event",
              `Transcript event not found: ${describeValue(rawEvidence)}`,
            ),
          );
        } else if (err instanceof TranscriptError) {
          errors.push(
            makeError(index, noteId, "evidence_event", "invalid_evidence_event", err.message),
          );
        } else {
          throw err;
        }
      }
    }

    if (
      noteValid &&
      note !== null &&
      bodyValid &&
      statusValid &&
      reasonValid &&
      evidenceValid
    ) {
      validated.push({
        note,
        new_body: rawBody as string,
        new_status: rawStatus as NoteStatus,
        reason: rawReason as string,
        evidence_event: rawEvidence as string,
      });
    }
  }

  if (errors.length > 0) {
    throw new AuditValidationError(errors);
  }
  return validated;
}

export async function auditNotes(store: MemStore, dreamer: Dreamer): Promise<AuditResult> {
  if (
    typeof dreamer !== "object" ||
    dreamer === null ||
    typeof (dreamer as Dreamer).completeJson !== "function"
  ) {
    throw new Error("dreamer must provide a callable completeJson(stage, payload)");
  }

  const notes = new NoteStore(store);
  const transcripts = new TranscriptStore(store);
  const activeNotes = new Map<string, MemoryNote>();
  for (const note of notes.list()) {
    if (ACTIVE_STATUSES.has(note.status)) {
      activeNotes.set(note.id, note);
    }
  }

  const compact = !(dreamer instanceof ScriptedDreamer);
  if (compact && activeNotes.size === 0) {
    return new AuditResult({ checked: 0, corrected: 0 });
  }

  const activeList = [...activeNotes.values()];
  const payload: AuditPayload = {
    instructions: AUDIT_INSTRUCTIONS,
    notes: activeList.map((note) =>
      noteToPayload(note, transcripts, compact ? AUDIT_EVENT_CONTENT_MAX_CHARS : undefined),
    ),
    session_events: collectSessionEvents(transcripts, activeList, compact),
  };
  const response: unknown = await dreamer.completeJson("audit", payload);
  if (!isPlainObject(response)) {
    throw new AuditValidationError([
      makeError(
        -1,
        null,
        null,
        "invalid_response",
        `Audit response must be a JSON object, got ${typeName(response)}`,
      ),
    ]);
  }

  const validated = validateCorrections(response, notes, transcripts, activeNotes);

  const items: AuditItem[] = [];
  for (const correction of validated) {
    const existing = correction.note;
    const sources = [...existing.source_events];
    if (!sources.includes(correction.evidence_event)) {
      sources.push(correction.evidence_event);
    }
    const updated = notes.update(existing.id, {
      body: correction.new_body,
      status: correction.new_status,
      sourceEvents: sources,
    });
    items.push({
      note_id: updated.id,
      old_body: existing.body,
      new_body: updated.body,
      old_status: existing.status,
      new_status: updated.status,
      reason: correction.reason,
      evidence_event: correction.evidence_event,
    });
  }

  return new AuditResult({
    checked: activeNotes.size,
    corrected: items.length,
    items,
  });
}

ScriptedDreamer.registerDefaultHandler("audit", deterministicAudit);
