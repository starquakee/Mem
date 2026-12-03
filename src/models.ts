import { createHash } from "node:crypto";

import { pyStrip } from "./frontmatter.js";

export const ROLES = ["user", "assistant", "tool", "system"] as const;
export type Role = (typeof ROLES)[number];

export const EVENT_KINDS = ["message", "tool_call", "tool_result", "feedback"] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

export const NOTE_STATUSES = ["unverified", "verified", "stale"] as const;
export type NoteStatus = (typeof NOTE_STATUSES)[number];

export const SEARCH_LAYERS = ["note", "wiki", "transcript"] as const;
export type SearchLayer = (typeof SEARCH_LAYERS)[number];

export const DREAM_RUN_STATUSES = ["running", "completed", "failed", "rolled_back"] as const;
export type DreamRunStatus = (typeof DREAM_RUN_STATUSES)[number];

export const SLUG_PATTERN = "^[a-z0-9][a-z0-9-]*$";
export const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
export const NOTE_ID_PATTERN = "^note-\\d{8}-[0-9a-f]{6}$";
export const NOTE_ID_RE = /^note-\d{8}-[0-9a-f]{6}$/;
export const HEX_HASH_RE = /^[0-9a-f]{64}$/;
export const GENESIS_HASH = "0".repeat(64);

const TOKEN_RE = /[\u4e00-\u9fff]|[A-Za-z0-9_]+|[^\s]/gu;

const START_WALL_MS = Date.now();
const START_HRTIME_NS = process.hrtime.bigint();
let lastTimestampUs = -1n;

export interface TranscriptEvent {
  id: string;
  session_id: string;
  seq: number;
  timestamp: string;
  role: Role;
  kind: EventKind;
  content: string;
  metadata: Record<string, unknown>;
  prev_hash: string;
  hash: string;
}

export type TranscriptEventPayload = Omit<TranscriptEvent, "hash">;

export interface MemoryNote {
  id: string;
  session_id: string;
  body: string;
  status: NoteStatus;
  tags: string[];
  source_events: string[];
  use_count: number;
  created_at: string;
  updated_at: string;
}

export interface WikiPage {
  slug: string;
  title: string;
  body: string;
  source_notes: string[];
  source_events: string[];
  updated_at: string;
}

export interface SearchResult {
  doc_id: string;
  layer: SearchLayer;
  title: string;
  snippet: string;
  score: number;
  source_events: string[];
}

export interface DreamRun {
  run_id: string;
  status: DreamRunStatus;
  started_at: string;
  finished_at: string | null;
  stages: Record<string, unknown>[];
  counts: Record<string, number>;
  before_memory_md: string;
  after_memory_md: string;
  bloat_check: Record<string, unknown>;
  snapshot_id: string | null;
  error: string | null;
  rolled_back_at: string | null;
  actions: Record<string, unknown>[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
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

function requireStr(name: string, value: unknown, allowEmpty = false): string {
  if (typeof value !== "string") {
    throw new Error(`${name} must be a str, got ${typeName(value)}`);
  }
  if (!allowEmpty && !pyStrip(value)) {
    throw new Error(`${name} must be a non-empty string`);
  }
  return value;
}

function requireInt(name: string, value: unknown, minimum?: number): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Error(`${name} must be an int, got ${typeName(value)}`);
  }
  if (minimum !== undefined && value < minimum) {
    throw new Error(`${name} must be >= ${minimum}, got ${value}`);
  }
  return value;
}

function requireStrList(name: string, value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new Error(`${name} must be a list of strings, got ${typeName(value)}`);
  }
  return value.map((item) => requireStr(`${name} item`, item));
}

function requireStrDict(name: string, value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new Error(`${name} must be a dict with string keys`);
  }
  return { ...value };
}

function requireDictList(name: string, value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.some((item) => !isPlainObject(item))) {
    throw new Error(`${name} must be a list of dicts`);
  }
  return (value as Record<string, unknown>[]).map((item) => ({ ...item }));
}

function requireIntDict(name: string, value: unknown): Record<string, number> {
  if (!isPlainObject(value)) {
    throw new Error(`${name} must be a dict mapping string keys to ints`);
  }
  const entries = Object.entries(value).map(([key, val]) => {
    if (typeof val !== "number" || !Number.isInteger(val)) {
      throw new Error(`${name} must be a dict mapping string keys to ints`);
    }
    return [key, val] as const;
  });
  return Object.fromEntries(entries);
}

function requireSafeId(name: string, value: unknown): string {
  const text = requireStr(name, value);
  if (text === "." || text === ".." || /[/\\\0]/.test(text)) {
    throw new Error(`${name} must be a path-safe identifier, got ${JSON.stringify(text)}`);
  }
  return text;
}

function requireHexHash(name: string, value: unknown): string {
  if (typeof value !== "string" || !HEX_HASH_RE.test(value)) {
    throw new Error(`${name} must be 64 lowercase hex characters`);
  }
  return value;
}

function requireOneOf<T extends string>(
  name: string,
  value: unknown,
  allowed: readonly T[],
  label: string,
): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new Error(
      `Invalid ${label} ${JSON.stringify(value)}; expected one of ${JSON.stringify([...allowed].sort())}`,
    );
  }
  return value as T;
}

function checkKeys(
  data: unknown,
  required: readonly string[],
  optional: readonly string[],
  modelName: string,
): asserts data is Record<string, unknown> {
  if (!isPlainObject(data)) {
    throw new Error(`${modelName}.from_dict expects a mapping, got ${typeName(data)}`);
  }
  const missing = required.filter((key) => !(key in data)).sort();
  if (missing.length > 0) {
    throw new Error(`${modelName} missing required fields: ${missing.join(", ")}`);
  }
  const allowed = new Set([...required, ...optional]);
  const unknown = Object.keys(data)
    .filter((key) => !allowed.has(key))
    .sort();
  if (unknown.length > 0) {
    throw new Error(`${modelName} unknown fields: ${unknown.join(", ")}`);
  }
}

function withDefault<T>(value: unknown, fallback: () => T): unknown | T {
  return value === undefined ? fallback() : value;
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

export function nowIso(): string {
  const elapsedUs = (process.hrtime.bigint() - START_HRTIME_NS) / 1000n;
  let nowUs = BigInt(START_WALL_MS) * 1000n + elapsedUs;
  if (nowUs <= lastTimestampUs) {
    nowUs = lastTimestampUs + 1n;
  }
  lastTimestampUs = nowUs;
  const ms = nowUs / 1000n;
  const micros = nowUs % 1000n;
  const base = new Date(Number(ms)).toISOString().slice(0, -1);
  return `${base}${micros.toString().padStart(3, "0")}Z`;
}

export function estimateTokens(text: string): number {
  if (typeof text !== "string") {
    throw new Error(`text must be a str, got ${typeName(text)}`);
  }
  let tokens = 0;
  for (const match of text.matchAll(TOKEN_RE)) {
    const piece = match[0];
    const first = piece.codePointAt(0) ?? 0;
    if ((first >= 0x4e00 && first <= 0x9fff) || first > 0x7f) {
      tokens += 1;
    } else {
      tokens += Math.ceil(piece.length / 4);
    }
  }
  return tokens;
}

export function canonicalJson(value: unknown): string {
  if (value === null) {
    return "null";
  }
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) {
        throw new Error(`canonicalJson does not support non-finite numbers: ${value}`);
      }
      if (!Number.isSafeInteger(value)) {
        throw new Error(
          `canonicalJson requires safe integer numbers (floats and unsafe integers are not portable), got ${value}`,
        );
      }
      return String(value);
    case "string":
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        const items: string[] = [];
        for (let i = 0; i < value.length; i += 1) {
          items.push(canonicalJson(value[i]));
        }
        return `[${items.join(",")}]`;
      }
      if (!isPlainObject(value)) {
        throw new Error(`canonicalJson only supports plain objects, got ${typeName(value)}`);
      }
      const keys = Object.keys(value).sort(compareCodePoints);
      const entries = keys.map(
        (key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`,
      );
      return `{${entries.join(",")}}`;
    }
    default:
      throw new Error(`canonicalJson does not support ${typeof value}`);
  }
}

export function sha256Hex(text: string): string {
  if (typeof text !== "string") {
    throw new Error(`text must be a str, got ${typeName(text)}`);
  }
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function isValidSlug(slug: unknown): slug is string {
  return typeof slug === "string" && SLUG_RE.test(slug);
}

export function validateSlug(slug: unknown): string {
  if (!isValidSlug(slug)) {
    throw new Error(`Invalid wiki slug ${JSON.stringify(slug)}; must match ${SLUG_PATTERN}`);
  }
  return slug;
}

export function eventHashPayload(event: TranscriptEventPayload): Record<string, unknown> {
  return {
    id: event.id,
    session_id: event.session_id,
    seq: event.seq,
    timestamp: event.timestamp,
    role: event.role,
    kind: event.kind,
    content: event.content,
    metadata: event.metadata,
    prev_hash: event.prev_hash,
  };
}

export function computeEventHash(event: TranscriptEventPayload): string {
  validateTranscriptEventPayload(event);
  return sha256Hex(canonicalJson(eventHashPayload(event)));
}

export function verifyEventHash(event: TranscriptEvent): boolean {
  try {
    if (typeof event.hash !== "string" || !HEX_HASH_RE.test(event.hash)) {
      return false;
    }
    return event.hash === computeEventHash(event);
  } catch {
    return false;
  }
}

function validateTranscriptEventPayload(event: unknown): void {
  if (!isPlainObject(event)) {
    throw new Error(`TranscriptEvent expects a mapping, got ${typeName(event)}`);
  }
  requireSafeId("id", event.id);
  requireSafeId("session_id", event.session_id);
  requireInt("seq", event.seq, 1);
  requireOneOf("role", event.role, ROLES, "role");
  requireOneOf("kind", event.kind, EVENT_KINDS, "kind");
  requireStr("content", event.content, true);
  requireStr("timestamp", event.timestamp);
  requireStrDict("metadata", event.metadata);
  requireHexHash("prev_hash", event.prev_hash);
}

export function validateTranscriptEvent(event: unknown): TranscriptEvent {
  if (!isPlainObject(event)) {
    throw new Error(`TranscriptEvent expects a mapping, got ${typeName(event)}`);
  }
  checkKeys(
    event,
    ["id", "session_id", "seq", "timestamp", "role", "kind", "content", "metadata", "prev_hash", "hash"],
    [],
    "TranscriptEvent",
  );
  validateTranscriptEventPayload(event);
  return {
    id: event.id as string,
    session_id: event.session_id as string,
    seq: event.seq as number,
    timestamp: event.timestamp as string,
    role: event.role as Role,
    kind: event.kind as EventKind,
    content: event.content as string,
    metadata: { ...(event.metadata as Record<string, unknown>) },
    prev_hash: event.prev_hash as string,
    hash: requireHexHash("hash", event.hash),
  };
}

export function parseTranscriptEvent(data: unknown): TranscriptEvent {
  checkKeys(
    data,
    ["id", "session_id", "seq", "role", "kind", "content", "prev_hash", "hash"],
    ["timestamp", "metadata"],
    "TranscriptEvent",
  );
  return validateTranscriptEvent({
    id: data.id,
    session_id: data.session_id,
    seq: data.seq,
    timestamp: withDefault(data.timestamp, nowIso),
    role: data.role,
    kind: data.kind,
    content: data.content,
    metadata: withDefault(data.metadata, () => ({})),
    prev_hash: data.prev_hash,
    hash: data.hash,
  });
}

export function validateMemoryNote(note: unknown): MemoryNote {
  checkKeys(
    note,
    ["id", "session_id", "body", "status", "tags", "source_events", "use_count", "created_at", "updated_at"],
    [],
    "MemoryNote",
  );
  return {
    id: requireSafeId("id", note.id),
    session_id: requireSafeId("session_id", note.session_id),
    body: requireStr("body", note.body),
    status: requireOneOf("status", note.status, NOTE_STATUSES, "note status"),
    tags: requireStrList("tags", note.tags),
    source_events: requireStrList("source_events", note.source_events),
    use_count: requireInt("use_count", note.use_count, 0),
    created_at: requireStr("created_at", note.created_at),
    updated_at: requireStr("updated_at", note.updated_at),
  };
}

export function parseMemoryNote(data: unknown): MemoryNote {
  checkKeys(
    data,
    ["id", "session_id", "body"],
    ["status", "tags", "source_events", "use_count", "created_at", "updated_at"],
    "MemoryNote",
  );
  return validateMemoryNote({
    id: data.id,
    session_id: data.session_id,
    body: data.body,
    status: withDefault(data.status, () => "unverified"),
    tags: withDefault(data.tags, () => []),
    source_events: withDefault(data.source_events, () => []),
    use_count: withDefault(data.use_count, () => 0),
    created_at: withDefault(data.created_at, nowIso),
    updated_at: withDefault(data.updated_at, nowIso),
  });
}

export function validateWikiPage(page: unknown): WikiPage {
  checkKeys(
    page,
    ["slug", "title", "body", "source_notes", "source_events", "updated_at"],
    [],
    "WikiPage",
  );
  return {
    slug: validateSlug(page.slug),
    title: requireStr("title", page.title),
    body: requireStr("body", page.body, true),
    source_notes: requireStrList("source_notes", page.source_notes),
    source_events: requireStrList("source_events", page.source_events),
    updated_at: requireStr("updated_at", page.updated_at),
  };
}

export function parseWikiPage(data: unknown): WikiPage {
  checkKeys(
    data,
    ["slug", "title", "body"],
    ["source_notes", "source_events", "updated_at"],
    "WikiPage",
  );
  return validateWikiPage({
    slug: data.slug,
    title: data.title,
    body: data.body,
    source_notes: withDefault(data.source_notes, () => []),
    source_events: withDefault(data.source_events, () => []),
    updated_at: withDefault(data.updated_at, nowIso),
  });
}

export function validateSearchResult(result: unknown): SearchResult {
  checkKeys(
    result,
    ["doc_id", "layer", "title", "snippet", "score", "source_events"],
    [],
    "SearchResult",
  );
  const score: unknown = result.score;
  if (typeof score !== "number") {
    throw new Error(`score must be a number, got ${typeName(score)}`);
  }
  if (!Number.isFinite(score) || score < 0) {
    throw new Error(`score must be a finite non-negative number, got ${score}`);
  }
  return {
    doc_id: requireStr("doc_id", result.doc_id),
    layer: requireOneOf("layer", result.layer, SEARCH_LAYERS, "search layer"),
    title: requireStr("title", result.title, true),
    snippet: requireStr("snippet", result.snippet, true),
    score,
    source_events: requireStrList("source_events", result.source_events),
  };
}

export function parseSearchResult(data: unknown): SearchResult {
  checkKeys(
    data,
    ["doc_id", "layer", "title", "snippet", "score"],
    ["source_events"],
    "SearchResult",
  );
  return validateSearchResult({
    doc_id: data.doc_id,
    layer: data.layer,
    title: data.title,
    snippet: data.snippet,
    score: data.score,
    source_events: withDefault(data.source_events, () => []),
  });
}

export function validateDreamRun(run: unknown): DreamRun {
  checkKeys(
    run,
    [
      "run_id",
      "status",
      "started_at",
      "finished_at",
      "stages",
      "counts",
      "before_memory_md",
      "after_memory_md",
      "bloat_check",
      "snapshot_id",
      "error",
      "rolled_back_at",
      "actions",
    ],
    [],
    "DreamRun",
  );
  const finishedAt = run.finished_at === null ? null : requireStr("finished_at", run.finished_at);
  const rolledBackAt =
    run.rolled_back_at === null ? null : requireStr("rolled_back_at", run.rolled_back_at);
  const error = run.error === null ? null : requireStr("error", run.error);
  const snapshotId =
    run.snapshot_id === null ? null : requireSafeId("snapshot_id", run.snapshot_id);
  return {
    run_id: requireSafeId("run_id", run.run_id),
    status: requireOneOf("status", run.status, DREAM_RUN_STATUSES, "dream run status"),
    started_at: requireStr("started_at", run.started_at),
    finished_at: finishedAt,
    stages: requireDictList("stages", run.stages),
    counts: requireIntDict("counts", run.counts),
    before_memory_md: requireStr("before_memory_md", run.before_memory_md, true),
    after_memory_md: requireStr("after_memory_md", run.after_memory_md, true),
    bloat_check: requireStrDict("bloat_check", run.bloat_check),
    snapshot_id: snapshotId,
    error,
    rolled_back_at: rolledBackAt,
    actions: requireDictList("actions", run.actions),
  };
}

export function parseDreamRun(data: unknown): DreamRun {
  checkKeys(
    data,
    ["run_id"],
    [
      "status",
      "started_at",
      "finished_at",
      "stages",
      "counts",
      "before_memory_md",
      "after_memory_md",
      "bloat_check",
      "snapshot_id",
      "error",
      "rolled_back_at",
      "actions",
    ],
    "DreamRun",
  );
  return validateDreamRun({
    run_id: data.run_id,
    status: withDefault(data.status, () => "completed"),
    started_at: withDefault(data.started_at, nowIso),
    finished_at: withDefault(data.finished_at, () => null),
    stages: withDefault(data.stages, () => []),
    counts: withDefault(data.counts, () => ({})),
    before_memory_md: withDefault(data.before_memory_md, () => ""),
    after_memory_md: withDefault(data.after_memory_md, () => ""),
    bloat_check: withDefault(data.bloat_check, () => ({})),
    snapshot_id: withDefault(data.snapshot_id, () => null),
    error: withDefault(data.error, () => null),
    rolled_back_at: withDefault(data.rolled_back_at, () => null),
    actions: withDefault(data.actions, () => []),
  });
}
