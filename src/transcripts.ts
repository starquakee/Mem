import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import {
  EVENT_KINDS,
  GENESIS_HASH,
  ROLES,
  canonicalJson,
  computeEventHash,
  estimateTokens,
  nowIso,
  parseTranscriptEvent,
  verifyEventHash,
  type EventKind,
  type Role,
  type TranscriptEvent,
} from "./models.js";
import {
  DEFAULT_LOCK_STALE_MS,
  DEFAULT_LOCK_TIMEOUT_MS,
  LockError,
  MemStore,
  withFileLock,
  type FileLockOptions,
} from "./store.js";

export const EVENT_ID_RE = /^evt_([0-9]{6,})$/;
export const SESSION_SUFFIX = ".jsonl";
export const TRANSCRIPT_LOCKS_DIR = ".locks";

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export class TranscriptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TranscriptError";
  }
}

export class EventNotFoundError extends TranscriptError {
  constructor(message: string) {
    super(message);
    this.name = "EventNotFoundError";
  }
}

export interface TranscriptStats {
  sessions: number;
  events: number;
  total_chars: number;
  estimated_tokens: number;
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

function isWellFormedString(value: string): boolean {
  return !LONE_SURROGATE_RE.test(value);
}

export function validateSessionId(sessionId: unknown): string {
  if (typeof sessionId !== "string" || !sessionId.trim()) {
    throw new TranscriptError("session_id must be a non-empty string");
  }
  if (
    !isWellFormedString(sessionId) ||
    sessionId === "." ||
    sessionId === ".." ||
    /[/\\\0]/.test(sessionId)
  ) {
    throw new TranscriptError(
      `session_id must be a path-safe identifier, got ${JSON.stringify(sessionId)}`,
    );
  }
  return sessionId;
}

function checkMetadataStrings(value: unknown, seen: WeakSet<object>): void {
  if (typeof value === "string") {
    if (!isWellFormedString(value)) {
      throw new TranscriptError("metadata must be valid UTF-8 without lone surrogates");
    }
    return;
  }
  if (typeof value !== "object" || value === null || seen.has(value)) {
    return;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      checkMetadataStrings(item, seen);
    }
    return;
  }
  if (isPlainObject(value)) {
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new TranscriptError("metadata must be a dict with string keys");
    }
    for (const key of Object.keys(value)) {
      if (!isWellFormedString(key)) {
        throw new TranscriptError("metadata must be valid UTF-8 without lone surrogates");
      }
      checkMetadataStrings(value[key], seen);
    }
  }
}

export function validateTranscriptMetadata(metadata: unknown): Record<string, unknown> {
  if (metadata === undefined || metadata === null) {
    return {};
  }
  if (!isPlainObject(metadata)) {
    throw new TranscriptError(`metadata must be a mapping, got ${typeName(metadata)}`);
  }
  checkMetadataStrings(metadata, new WeakSet());
  let encoded: string;
  try {
    encoded = canonicalJson(metadata);
  } catch (err) {
    throw new TranscriptError(
      `metadata must be JSON-serializable: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return JSON.parse(encoded) as Record<string, unknown>;
}

function formatEventId(seq: number): string {
  return `evt_${String(seq).padStart(6, "0")}`;
}

function decodeUtf8(buffer: Buffer, filePath: string): string {
  try {
    return UTF8_DECODER.decode(buffer);
  } catch (err) {
    throw new TranscriptError(
      `Transcript ${filePath} is not valid UTF-8: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function assertNotSymlink(filePath: string): void {
  if (lstatOrNull(filePath)?.isSymbolicLink()) {
    throw new TranscriptError(`Refusing to access symlinked transcript ${filePath}`);
  }
}

function parseEvents(raw: string, filePath: string): TranscriptEvent[] {
  const events: TranscriptEvent[] = [];
  const lines = raw.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  for (let index = 0; index < lines.length; index += 1) {
    const lineno = index + 1;
    const line = lines[index];
    if (!line.trim()) {
      throw new TranscriptError(`Corrupt transcript line ${lineno} in ${filePath}: blank line`);
    }
    try {
      const data: unknown = JSON.parse(line);
      if (!isPlainObject(data)) {
        throw new Error(`expected JSON object, got ${typeName(data)}`);
      }
      events.push(parseTranscriptEvent(data));
    } catch (err) {
      throw new TranscriptError(
        `Corrupt transcript line ${lineno} in ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return events;
}

function eventsFormValidChain(events: readonly TranscriptEvent[], sessionId: string): boolean {
  let expectedPrevHash = GENESIS_HASH;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    const expectedSeq = index + 1;
    if (event.session_id !== sessionId) {
      return false;
    }
    if (event.seq !== expectedSeq || event.id !== formatEventId(expectedSeq)) {
      return false;
    }
    if (event.prev_hash !== expectedPrevHash) {
      return false;
    }
    if (!verifyEventHash(event)) {
      return false;
    }
    expectedPrevHash = event.hash;
  }
  return true;
}

function readTranscriptEvents(filePath: string): TranscriptEvent[] {
  assertNotSymlink(filePath);
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(filePath, flags);
  } catch (err) {
    if (isNodeError(err, "ENOENT")) {
      return [];
    }
    if (isNodeError(err, "ELOOP")) {
      throw new TranscriptError(`Refusing to access symlinked transcript ${filePath}`);
    }
    throw err;
  }
  try {
    return parseEvents(decodeUtf8(readFileSync(fd), filePath), filePath);
  } finally {
    closeSync(fd);
  }
}

function validateAppendArgs(
  sessionId: unknown,
  role: unknown,
  kind: unknown,
  content: unknown,
  metadata: unknown,
): {
  safeId: string;
  role: Role;
  kind: EventKind;
  content: string;
  metadata: Record<string, unknown>;
} {
  const safeId = validateSessionId(sessionId);
  if (typeof role !== "string" || !(ROLES as readonly string[]).includes(role)) {
    throw new TranscriptError(
      `Invalid role ${JSON.stringify(role)}; expected one of ${JSON.stringify([...ROLES].sort())}`,
    );
  }
  if (typeof kind !== "string" || !(EVENT_KINDS as readonly string[]).includes(kind)) {
    throw new TranscriptError(
      `Invalid kind ${JSON.stringify(kind)}; expected one of ${JSON.stringify([...EVENT_KINDS].sort())}`,
    );
  }
  if (typeof content !== "string") {
    throw new TranscriptError(`content must be a str, got ${typeName(content)}`);
  }
  if (!isWellFormedString(content)) {
    throw new TranscriptError("content must be valid UTF-8 without lone surrogates");
  }
  return {
    safeId,
    role: role as Role,
    kind: kind as EventKind,
    content,
    metadata: validateTranscriptMetadata(metadata),
  };
}

export class TranscriptStore {
  readonly store: MemStore;

  constructor(store: MemStore) {
    if (!(store instanceof MemStore)) {
      throw new Error("store must be a MemStore instance");
    }
    this.store = store;
  }

  sessionPath(sessionId: string): string {
    return path.join(this.store.transcriptsDir, `${validateSessionId(sessionId)}${SESSION_SUFFIX}`);
  }

  sessionLockPath(sessionId: string): string {
    return path.join(
      this.store.transcriptsDir,
      TRANSCRIPT_LOCKS_DIR,
      `${validateSessionId(sessionId)}.lock`,
    );
  }

  append(
    sessionId: string,
    role: string,
    kind: string,
    content: string,
    metadata?: Record<string, unknown> | null,
    lockOptions?: FileLockOptions,
  ): TranscriptEvent {
    const args = validateAppendArgs(sessionId, role, kind, content, metadata);
    const filePath = this.sessionPath(args.safeId);
    return withFileLock(
      this.sessionLockPath(args.safeId),
      () => this.appendLocked(filePath, args),
      lockOptions,
    );
  }

  /**
   * Non-blocking async append. Acquires the session lockfile via `withFileLock` with
   * `timeoutMs: 0` and retries with async backoff so the lock is never held across an
   * `await` (unlike `withFileLockAsync`, whose pre-callback `await` lets a same-process
   * sync `append` block the event loop on our own PID and deadlock).
   */
  async appendAsync(
    sessionId: string,
    role: string,
    kind: string,
    content: string,
    metadata?: Record<string, unknown> | null,
    lockOptions?: FileLockOptions,
  ): Promise<TranscriptEvent> {
    const args = validateAppendArgs(sessionId, role, kind, content, metadata);
    const filePath = this.sessionPath(args.safeId);
    const lockPath = this.sessionLockPath(args.safeId);
    const timeoutMs = lockOptions?.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    const staleMs = lockOptions?.staleMs ?? DEFAULT_LOCK_STALE_MS;
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new TranscriptError(`timeoutMs must be a non-negative finite number, got ${timeoutMs}`);
    }
    if (typeof staleMs !== "number" || !Number.isFinite(staleMs) || staleMs <= 0) {
      throw new TranscriptError(`staleMs must be a positive finite number, got ${staleMs}`);
    }
    const deadline = Date.now() + timeoutMs;
    let attempt = 0;
    for (;;) {
      try {
        return withFileLock(lockPath, () => this.appendLocked(filePath, args), {
          timeoutMs: 0,
          staleMs,
        });
      } catch (err) {
        if (!(err instanceof LockError)) {
          throw err;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw err;
        }
        const backoff = Math.min(50, 5 * 2 ** Math.min(attempt, 4)) + Math.floor(Math.random() * 5);
        await sleep(Math.max(0, Math.min(remaining, backoff)));
        attempt += 1;
      }
    }
  }

  private appendLocked(
    filePath: string,
    args: {
      safeId: string;
      role: Role;
      kind: EventKind;
      content: string;
      metadata: Record<string, unknown>;
    },
  ): TranscriptEvent {
    const { safeId, role, kind, content, metadata } = args;
    assertNotSymlink(filePath);
    mkdirSync(path.dirname(filePath), { recursive: true });
    const flags =
      constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0);
    let fd: number;
    try {
      fd = openSync(filePath, flags, 0o644);
    } catch (err) {
      if (isNodeError(err, "ELOOP")) {
        throw new TranscriptError(`Refusing to access symlinked transcript ${filePath}`);
      }
      throw err;
    }
    try {
      const raw = decodeUtf8(readFileSync(fd), filePath);
      if (raw.length > 0 && !raw.endsWith("\n")) {
        throw new TranscriptError(
          `Cannot append to session ${JSON.stringify(safeId)}: existing transcript log is not newline-terminated`,
        );
      }
      const events = parseEvents(raw, filePath);
      if (!eventsFormValidChain(events, safeId)) {
        throw new TranscriptError(
          `Cannot append to session ${JSON.stringify(safeId)}: existing transcript chain is invalid`,
        );
      }
      const seq = events.length + 1;
      const event: TranscriptEvent = {
        id: formatEventId(seq),
        session_id: safeId,
        seq,
        timestamp: nowIso(),
        role,
        kind,
        content,
        metadata,
        prev_hash: events.length > 0 ? events[events.length - 1].hash : GENESIS_HASH,
        hash: GENESIS_HASH,
      };
      event.hash = computeEventHash(event);
      writeFileSync(fd, `${canonicalJson(event)}\n`, "utf8");
      fsyncSync(fd);
      return event;
    } finally {
      closeSync(fd);
    }
  }

  listSessions(): string[] {
    const directory = this.store.transcriptsDir;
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
    const sessions: string[] = [];
    for (const name of readdirSync(directory)) {
      if (!name.endsWith(SESSION_SUFFIX)) {
        continue;
      }
      const entryStat = lstatOrNull(path.join(directory, name));
      if (entryStat === null || entryStat.isSymbolicLink() || !entryStat.isFile()) {
        continue;
      }
      const sessionId = name.slice(0, -SESSION_SUFFIX.length);
      try {
        validateSessionId(sessionId);
      } catch {
        continue;
      }
      sessions.push(sessionId);
    }
    return sessions.sort(compareCodePoints);
  }

  readSession(sessionId: string): TranscriptEvent[] {
    return readTranscriptEvents(this.sessionPath(sessionId));
  }

  getEvent(ref: string): TranscriptEvent {
    if (typeof ref !== "string" || !ref.trim()) {
      throw new TranscriptError("ref must be a non-empty '<session_id>:<event_id>' string");
    }
    const sepIndex = ref.lastIndexOf(":");
    if (sepIndex <= 0 || sepIndex === ref.length - 1) {
      throw new TranscriptError(
        `Invalid event ref ${JSON.stringify(ref)}; expected '<session_id>:<event_id>'`,
      );
    }
    const safeId = validateSessionId(ref.slice(0, sepIndex));
    const eventId = ref.slice(sepIndex + 1);
    const match = EVENT_ID_RE.exec(eventId);
    if (match === null) {
      throw new TranscriptError(
        `Invalid event_id ${JSON.stringify(eventId)} in ref ${JSON.stringify(ref)}`,
      );
    }
    const seq = Number(match[1]);
    if (seq < 1) {
      throw new TranscriptError(
        `Event sequence must be >= 1 in ref ${JSON.stringify(ref)}`,
      );
    }
    const events = this.readSession(safeId);
    if (seq > events.length || events[seq - 1].id !== eventId) {
      throw new EventNotFoundError(`Transcript event not found: ${JSON.stringify(ref)}`);
    }
    return events[seq - 1];
  }

  verifyChain(sessionId: string): boolean {
    const filePath = this.sessionPath(sessionId);
    try {
      return eventsFormValidChain(readTranscriptEvents(filePath), sessionId);
    } catch {
      return false;
    }
  }

  stats(): TranscriptStats {
    const sessions = this.listSessions();
    let eventCount = 0;
    let totalChars = 0;
    let estimatedTokens = 0;
    for (const sessionId of sessions) {
      for (const event of this.readSession(sessionId)) {
        eventCount += 1;
        totalChars += Array.from(event.content).length;
        estimatedTokens += estimateTokens(event.content);
      }
    }
    return {
      sessions: sessions.length,
      events: eventCount,
      total_chars: totalChars,
      estimated_tokens: estimatedTokens,
    };
  }
}
