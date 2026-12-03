import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  type Stats,
} from "node:fs";
import path from "node:path";

import {
  FrontmatterError,
  parseFrontmatter,
  pyStrip,
  serializeFrontmatter,
  type FrontmatterMetadata,
} from "./frontmatter.js";
import {
  NOTE_STATUSES,
  nowIso,
  validateMemoryNote,
  type MemoryNote,
  type NoteStatus,
} from "./models.js";
import { atomicWriteText, MemStore } from "./store.js";

export const NOTE_SUFFIX = ".md";

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const REQUIRED_NOTE_FIELDS = ["id", "session_id", "created_at", "updated_at"] as const;
const OPTIONAL_NOTE_FIELDS = ["status", "tags", "source_events", "use_count"] as const;
const ALLOWED_NOTE_FIELDS: ReadonlySet<string> = new Set([
  ...REQUIRED_NOTE_FIELDS,
  ...OPTIONAL_NOTE_FIELDS,
]);

export class NoteError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "NoteError";
  }
}

export class NoteNotFoundError extends NoteError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "NoteNotFoundError";
  }
}

export class NoteExistsError extends NoteError {
  readonly code = "EEXIST";

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "NoteExistsError";
  }
}

export interface CreateNoteOptions {
  body: string;
  sessionId: string;
  sourceEvents?: Iterable<string>;
  tags?: Iterable<string>;
  status?: NoteStatus;
  noteId?: string;
}

export interface UpdateNotePatch {
  body?: string;
  status?: NoteStatus;
  tags?: Iterable<string>;
  sourceEvents?: Iterable<string>;
  incrementUse?: boolean;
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

function isNodeError(err: unknown, code: string): boolean {
  return err instanceof Error && (err as NodeJS.ErrnoException).code === code;
}

function lstatOrNull(target: string): Stats | null {
  try {
    return lstatSync(target);
  } catch (err) {
    if (isNodeError(err, "ENOENT")) {
      return null;
    }
    throw err;
  }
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

function decodeUtf8(buffer: Buffer, filePath: string): string {
  try {
    return UTF8_DECODER.decode(buffer);
  } catch (err) {
    throw new NoteError(
      `Note ${filePath} is not valid UTF-8: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

function requireSafeId(name: string, value: unknown): string {
  if (typeof value !== "string" || !pyStrip(value)) {
    throw new NoteError(`${name} must be a non-empty string`);
  }
  if (
    LONE_SURROGATE_RE.test(value) ||
    value === "." ||
    value === ".." ||
    /[/\\\0]/.test(value)
  ) {
    throw new NoteError(`${name} must be a path-safe identifier, got ${describeValue(value)}`);
  }
  return value;
}

function validateStatus(status: unknown): NoteStatus {
  if (typeof status !== "string" || !(NOTE_STATUSES as readonly string[]).includes(status)) {
    throw new NoteError(
      `Invalid note status ${describeValue(status)}; expected one of ${JSON.stringify([...NOTE_STATUSES].sort())}`,
    );
  }
  return status as NoteStatus;
}

function validateBody(body: unknown): string {
  if (typeof body !== "string") {
    throw new NoteError(`body must be a str, got ${typeName(body)}`);
  }
  if (LONE_SURROGATE_RE.test(body)) {
    throw new NoteError("body must be valid UTF-8 without lone surrogates");
  }
  const normalized = pyStrip(body);
  if (!normalized) {
    throw new NoteError("body must be a non-empty string");
  }
  return normalized;
}

function coerceStrList(name: string, value: unknown): string[] {
  if (
    typeof value === "string" ||
    typeof value !== "object" ||
    value === null ||
    ArrayBuffer.isView(value) ||
    typeof (value as Iterable<unknown>)[Symbol.iterator] !== "function"
  ) {
    throw new NoteError(`${name} must be an iterable of strings, got ${typeName(value)}`);
  }
  const items: string[] = [];
  for (const item of value as Iterable<unknown>) {
    if (typeof item !== "string" || !pyStrip(item)) {
      throw new NoteError(`${name} items must be non-empty strings, got ${describeValue(item)}`);
    }
    items.push(item);
  }
  return items;
}

function requireStrField(name: string, value: unknown): string {
  if (typeof value !== "string" || !pyStrip(value)) {
    throw new NoteError(`Frontmatter field ${describeValue(name)} must be a non-empty string`);
  }
  return value;
}

function requireStrListField(name: string, value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new NoteError(`Frontmatter field ${describeValue(name)} must be a list of strings`);
  }
  return coerceStrList(name, value);
}

function generateNoteId(): string {
  const yyyymmdd = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  return `note-${yyyymmdd}-${randomBytes(3).toString("hex")}`;
}

export class NoteStore {
  readonly store: MemStore;

  constructor(store: MemStore) {
    if (!(store instanceof MemStore)) {
      throw new NoteError("store must be a MemStore instance");
    }
    this.store = store;
  }

  notePath(noteId: string): string {
    return path.join(this.store.notesDir, `${requireSafeId("note_id", noteId)}${NOTE_SUFFIX}`);
  }

  create(options: CreateNoteOptions): MemoryNote {
    if (!isPlainObject(options)) {
      throw new NoteError(`options must be a mapping, got ${typeName(options)}`);
    }
    const cleanBody = validateBody(options.body);
    const cleanSession = requireSafeId("session_id", options.sessionId);
    const cleanStatus =
      options.status === undefined ? ("unverified" as const) : validateStatus(options.status);
    const cleanTags = options.tags === undefined ? [] : coerceStrList("tags", options.tags);
    const cleanSources =
      options.sourceEvents === undefined
        ? []
        : coerceStrList("source_events", options.sourceEvents);

    let resolvedId: string;
    if (options.noteId == null) {
      let candidate = generateNoteId();
      while (lstatOrNull(this.notePath(candidate)) !== null) {
        candidate = generateNoteId();
      }
      resolvedId = candidate;
    } else {
      resolvedId = requireSafeId("note_id", options.noteId);
    }

    const filePath = this.notePath(resolvedId);
    if (lstatOrNull(filePath) !== null) {
      throw new NoteExistsError(`Note ${describeValue(resolvedId)} already exists at ${filePath}`);
    }

    const timestamp = nowIso();
    const note: MemoryNote = {
      id: resolvedId,
      session_id: cleanSession,
      body: cleanBody,
      status: cleanStatus,
      tags: cleanTags,
      source_events: cleanSources,
      use_count: 0,
      created_at: timestamp,
      updated_at: timestamp,
    };
    atomicWriteText(filePath, NoteStore.render(note));
    return note;
  }

  get(noteId: string): MemoryNote {
    return this.readNote(this.notePath(noteId));
  }

  list(status?: NoteStatus | null): MemoryNote[] {
    const filter = status == null ? null : validateStatus(status);
    const directory = this.store.notesDir;
    let dirStat: Stats;
    try {
      dirStat = statSync(directory);
    } catch (err) {
      if (isNodeError(err, "ENOENT")) {
        return [];
      }
      throw err;
    }
    if (!dirStat.isDirectory()) {
      return [];
    }
    const names = readdirSync(directory)
      .filter((name) => name.endsWith(NOTE_SUFFIX))
      .sort(compareCodePoints);
    const notes: MemoryNote[] = [];
    for (const name of names) {
      const filePath = path.join(directory, name);
      const entryStat = lstatOrNull(filePath);
      if (entryStat === null || entryStat.isSymbolicLink() || !entryStat.isFile()) {
        continue;
      }
      const note = this.readNote(filePath);
      if (filter === null || note.status === filter) {
        notes.push(note);
      }
    }
    return notes;
  }

  update(noteId: string, patch: UpdateNotePatch = {}): MemoryNote {
    if (!isPlainObject(patch)) {
      throw new NoteError(`patch must be a mapping, got ${typeName(patch)}`);
    }
    if (patch.incrementUse !== undefined && typeof patch.incrementUse !== "boolean") {
      throw new NoteError(`increment_use must be a bool, got ${typeName(patch.incrementUse)}`);
    }
    const incrementUse = patch.incrementUse ?? false;
    const existing = this.get(noteId);
    const updated: MemoryNote = {
      id: existing.id,
      session_id: existing.session_id,
      body: patch.body == null ? existing.body : validateBody(patch.body),
      status: patch.status == null ? existing.status : validateStatus(patch.status),
      tags: patch.tags == null ? [...existing.tags] : coerceStrList("tags", patch.tags),
      source_events:
        patch.sourceEvents == null
          ? [...existing.source_events]
          : coerceStrList("source_events", patch.sourceEvents),
      use_count: existing.use_count + (incrementUse ? 1 : 0),
      created_at: existing.created_at,
      updated_at: nowIso(),
    };
    atomicWriteText(this.notePath(updated.id), NoteStore.render(updated));
    return updated;
  }

  delete(noteId: string): void {
    const filePath = this.notePath(noteId);
    const stat = lstatOrNull(filePath);
    if (stat?.isSymbolicLink()) {
      throw new NoteError(`Refusing to delete symlinked note ${filePath}`);
    }
    if (!stat?.isFile()) {
      throw new NoteNotFoundError(`Note not found: ${describeValue(noteId)}`);
    }
    unlinkSync(filePath);
  }

  private static render(note: MemoryNote): string {
    return serializeFrontmatter(
      {
        id: note.id,
        created_at: note.created_at,
        updated_at: note.updated_at,
        session_id: note.session_id,
        status: note.status,
        tags: [...note.tags],
        source_events: [...note.source_events],
        use_count: note.use_count,
      },
      note.body,
    );
  }

  private readNote(filePath: string): MemoryNote {
    const stat = lstatOrNull(filePath);
    const stem = path.basename(filePath).slice(0, -NOTE_SUFFIX.length);
    if (stat?.isSymbolicLink()) {
      throw new NoteError(`Refusing to access symlinked note ${filePath}`);
    }
    if (!stat?.isFile()) {
      throw new NoteNotFoundError(`Note not found: ${describeValue(stem)}`);
    }

    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
    let fd: number;
    try {
      fd = openSync(filePath, flags);
    } catch (err) {
      if (isNodeError(err, "ENOENT")) {
        throw new NoteNotFoundError(`Note not found: ${describeValue(stem)}`);
      }
      if (isNodeError(err, "ELOOP")) {
        throw new NoteError(`Refusing to access symlinked note ${filePath}`);
      }
      throw err;
    }
    let raw: string;
    try {
      if (!fstatSync(fd).isFile()) {
        throw new NoteNotFoundError(`Note not found: ${describeValue(stem)}`);
      }
      raw = decodeUtf8(readFileSync(fd), filePath);
    } finally {
      closeSync(fd);
    }

    let metadata: FrontmatterMetadata;
    let body: string;
    try {
      [metadata, body] = parseFrontmatter(raw);
    } catch (err) {
      if (err instanceof FrontmatterError) {
        throw new NoteError(`Invalid frontmatter in note ${filePath}: ${err.message}`, {
          cause: err,
        });
      }
      throw err;
    }

    const missing = REQUIRED_NOTE_FIELDS.filter((key) => !Object.hasOwn(metadata, key)).sort();
    if (missing.length > 0) {
      throw new NoteError(
        `Note ${filePath} missing required frontmatter fields: ${missing.join(", ")}`,
      );
    }
    const unknown = Object.keys(metadata)
      .filter((key) => !ALLOWED_NOTE_FIELDS.has(key))
      .sort();
    if (unknown.length > 0) {
      throw new NoteError(
        `Note ${filePath} has unknown frontmatter fields: ${unknown.join(", ")}`,
      );
    }

    const noteId = requireSafeId("id", metadata.id);
    if (noteId !== stem) {
      throw new NoteError(
        `Note ID mismatch in ${filePath}: frontmatter id ${describeValue(noteId)} != filename ${describeValue(stem)}`,
      );
    }
    let useCount = 0;
    if (Object.hasOwn(metadata, "use_count")) {
      if (typeof metadata.use_count !== "number" || !Number.isInteger(metadata.use_count)) {
        throw new NoteError(`Frontmatter field 'use_count' must be an int in ${filePath}`);
      }
      useCount = metadata.use_count;
    }

    try {
      return validateMemoryNote({
        id: noteId,
        session_id: requireStrField("session_id", metadata.session_id),
        body,
        status: Object.hasOwn(metadata, "status")
          ? validateStatus(metadata.status)
          : "unverified",
        tags: Object.hasOwn(metadata, "tags")
          ? requireStrListField("tags", metadata.tags)
          : [],
        source_events: Object.hasOwn(metadata, "source_events")
          ? requireStrListField("source_events", metadata.source_events)
          : [],
        use_count: useCount,
        created_at: requireStrField("created_at", metadata.created_at),
        updated_at: requireStrField("updated_at", metadata.updated_at),
      });
    } catch (err) {
      if (err instanceof NoteError) {
        throw err;
      }
      throw new NoteError(
        `Invalid note ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  }
}
