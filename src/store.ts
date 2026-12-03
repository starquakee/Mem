import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import {
  DEFAULT_CONFIG,
  configToDict,
  parseConfig,
  validateConfig,
  type MemConfig,
} from "./config.js";
import { nowIso } from "./models.js";

export const SCHEMA_VERSION = 1;
export const DEFAULT_MEMORY_MD = "# Memory Index\n";
export const STORE_SUBDIRECTORIES = ["transcripts", "notes", "wiki", "runs", "snapshots"] as const;
export const SNAPSHOT_ENTRIES = ["MEMORY.md", "notes", "wiki"] as const;

export const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
export const DEFAULT_LOCK_STALE_MS = 30_000;

export class SchemaVersionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SchemaVersionError";
  }
}

export class SnapshotNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotNotFoundError";
  }
}

export class LockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LockError";
  }
}

export interface FileLockOptions {
  /** Max time to wait for a live holder before throwing LockError (default 10_000 ms). */
  timeoutMs?: number;
  /**
   * Age after which a lock is reclaimed even if its PID appears alive (default 30_000 ms).
   * For critical sections that can exceed this (e.g. LLM dream runs), pass a larger staleMs
   * or periodically refresh the lock file's mtime as a heartbeat.
   */
  staleMs?: number;
}

interface LockRecord {
  pid: number;
  created_at: string;
}

interface HeldLock {
  release(): void;
}

const WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4));
const HAS_PROCFS = process.platform === "linux" && existsSync("/proc/self/stat");

function typeName(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  return typeof value;
}

function isNodeError(err: unknown, code: string): boolean {
  return err instanceof Error && (err as NodeJS.ErrnoException).code === code;
}

function fileExistsError(message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = "EEXIST";
  return err;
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

function pathExists(target: string): boolean {
  return lstatOrNull(target) !== null;
}

function expandHome(root: string): string {
  if (root === "~") {
    return homedir();
  }
  if (root.startsWith("~/") || root.startsWith(`~${path.sep}`)) {
    return path.join(homedir(), root.slice(2));
  }
  return root;
}

function requireSafeId(name: string, value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} must be a non-empty string`);
  }
  if (value === "." || value === ".." || /[/\\\0]/.test(value)) {
    throw new Error(`${name} must be a path-safe identifier, got ${JSON.stringify(value)}`);
  }
  return value;
}

function validateMemDir(memDir: unknown): string {
  if (typeof memDir !== "string" || !memDir.trim()) {
    throw new Error("mem_dir must be a non-empty relative directory path");
  }
  if (memDir.includes("\\") || memDir.includes("\0")) {
    throw new Error(`Invalid mem_dir ${JSON.stringify(memDir)}`);
  }
  const parts = memDir.split("/").filter((part) => part !== "" && part !== ".");
  if (
    path.posix.isAbsolute(memDir) ||
    path.win32.isAbsolute(memDir) ||
    parts.includes("..") ||
    parts.length === 0
  ) {
    throw new Error(`mem_dir must stay inside root, got ${JSON.stringify(memDir)}`);
  }
  return memDir;
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = sortKeysDeep(record[key]);
    }
    return sorted;
  }
  return value;
}

function dumpJson(payload: object): string {
  return `${JSON.stringify(sortKeysDeep(payload), null, 2)}\n`;
}

function fsyncDir(directory: string): void {
  if (process.platform === "win32") {
    return;
  }
  let fd: number;
  try {
    fd = openSync(directory, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
  } catch {
    return;
  }
  try {
    fsyncSync(fd);
  } catch {
    // Some POSIX filesystems reject fsync on directory descriptors (e.g. EINVAL).
  } finally {
    closeSync(fd);
  }
}

function removeTreeQuietly(target: string): void {
  try {
    rmSync(target, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup so the original failure is not masked.
  }
}

function removePath(target: string): void {
  const stat = lstatOrNull(target);
  if (stat === null) {
    return;
  }
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    rmSync(target, { recursive: true, force: true });
  } else {
    unlinkSync(target);
  }
}

export function atomicWriteText(target: string, text: string): void {
  if (typeof text !== "string") {
    throw new Error(`text must be a str, got ${typeName(text)}`);
  }
  const parent = path.dirname(target);
  mkdirSync(parent, { recursive: true });

  let existingMode: number | undefined;
  try {
    existingMode = statSync(target).mode & 0o7777;
  } catch (err) {
    if (!isNodeError(err, "ENOENT")) {
      throw err;
    }
  }

  const tmpPath = path.join(
    parent,
    `.${path.basename(target)}.${randomBytes(8).toString("hex")}.tmp`,
  );
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, "wx", 0o600);
    writeFileSync(fd, text, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    if (existingMode !== undefined) {
      chmodSync(tmpPath, existingMode);
    }
    renameSync(tmpPath, target);
    fsyncDir(parent);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Descriptor may already be closed after a failed write/fsync.
      }
    }
    if (pathExists(tmpPath)) {
      unlinkSync(tmpPath);
    }
  }
}

export class MemStore {
  static readonly SCHEMA_VERSION = SCHEMA_VERSION;

  readonly root: string;
  readonly memDirName: string;
  readonly memDir: string;

  constructor(root: string, memDir = ".mem") {
    if (typeof root !== "string" || !root.trim()) {
      throw new Error("root must be a non-empty path string");
    }
    this.root = path.resolve(expandHome(root));
    this.memDirName = validateMemDir(memDir);
    this.memDir = path.join(this.root, this.memDirName);
    this.init();
  }

  get manifestPath(): string {
    return path.join(this.memDir, "manifest.json");
  }

  get configPath(): string {
    return path.join(this.memDir, "config.json");
  }

  get memoryPath(): string {
    return path.join(this.memDir, "MEMORY.md");
  }

  get memoryMdPath(): string {
    return path.join(this.memDir, "MEMORY.md");
  }

  get transcriptsDir(): string {
    return path.join(this.memDir, "transcripts");
  }

  get notesDir(): string {
    return path.join(this.memDir, "notes");
  }

  get wikiDir(): string {
    return path.join(this.memDir, "wiki");
  }

  get runsDir(): string {
    return path.join(this.memDir, "runs");
  }

  get snapshotsDir(): string {
    return path.join(this.memDir, "snapshots");
  }

  static atomicWriteText(target: string, text: string): void {
    atomicWriteText(target, text);
  }

  init(): void {
    this.checkSchemaVersion();
    mkdirSync(this.memDir, { recursive: true });
    for (const subdir of STORE_SUBDIRECTORIES) {
      mkdirSync(path.join(this.memDir, subdir), { recursive: true });
    }
    if (!existsSync(this.manifestPath)) {
      atomicWriteText(
        this.manifestPath,
        dumpJson({ schema_version: SCHEMA_VERSION, created_at: nowIso() }),
      );
    }
    if (!existsSync(this.configPath)) {
      this.writeConfig(DEFAULT_CONFIG);
    }
    if (!existsSync(this.memoryPath)) {
      atomicWriteText(this.memoryPath, DEFAULT_MEMORY_MD);
    }
  }

  readConfig(): MemConfig {
    const data: unknown = JSON.parse(readFileSync(this.configPath, "utf8"));
    return parseConfig(data);
  }

  writeConfig(config: MemConfig): void {
    const validated = validateConfig(config);
    atomicWriteText(this.configPath, dumpJson(configToDict(validated)));
  }

  snapshotPath(runId: string): string {
    return path.join(this.snapshotsDir, requireSafeId("run_id", runId));
  }

  createSnapshot(runId: string): string {
    const snapshotDir = this.snapshotPath(runId);
    if (pathExists(snapshotDir)) {
      throw fileExistsError(`Snapshot ${JSON.stringify(runId)} already exists at ${snapshotDir}`);
    }
    mkdirSync(this.snapshotsDir, { recursive: true });
    const stagingDir = mkdtempSync(path.join(this.snapshotsDir, `.${runId}.`));
    try {
      const memoryStat = lstatOrNull(this.memoryPath);
      if (memoryStat?.isSymbolicLink()) {
        throw new Error(`Refusing to snapshot symlinked ${this.memoryPath}`);
      }
      if (memoryStat?.isFile()) {
        copyFileSync(this.memoryPath, path.join(stagingDir, "MEMORY.md"));
      } else {
        atomicWriteText(path.join(stagingDir, "MEMORY.md"), DEFAULT_MEMORY_MD);
      }
      for (const name of ["notes", "wiki"] as const) {
        const source = path.join(this.memDir, name);
        const sourceStat = lstatOrNull(source);
        if (sourceStat?.isSymbolicLink()) {
          throw new Error(`Refusing to snapshot symlinked directory ${source}`);
        }
        const target = path.join(stagingDir, name);
        if (sourceStat?.isDirectory()) {
          cpSync(source, target, {
            recursive: true,
            verbatimSymlinks: true,
            preserveTimestamps: true,
          });
        } else {
          mkdirSync(target);
        }
      }
      renameSync(stagingDir, snapshotDir);
    } catch (err) {
      removeTreeQuietly(stagingDir);
      throw err;
    }
    fsyncDir(this.snapshotsDir);
    return snapshotDir;
  }

  restoreSnapshot(runId: string): void {
    const snapshotDir = this.snapshotPath(runId);
    const snapshotStat = lstatOrNull(snapshotDir);
    if (!snapshotStat?.isDirectory()) {
      throw new SnapshotNotFoundError(
        `Snapshot ${JSON.stringify(runId)} not found at ${snapshotDir}`,
      );
    }
    for (const name of SNAPSHOT_ENTRIES) {
      const entryStat = lstatOrNull(path.join(snapshotDir, name));
      const valid =
        name === "MEMORY.md" ? entryStat?.isFile() === true : entryStat?.isDirectory() === true;
      if (!valid) {
        throw new SnapshotNotFoundError(
          `Snapshot ${JSON.stringify(runId)} at ${snapshotDir} is incomplete`,
        );
      }
    }

    const stagedDir = mkdtempSync(path.join(this.memDir, ".restore-staging-"));
    const backupDir = mkdtempSync(path.join(this.memDir, ".restore-backup-"));
    const backedUp: string[] = [];
    const swapped: string[] = [];
    try {
      copyFileSync(path.join(snapshotDir, "MEMORY.md"), path.join(stagedDir, "MEMORY.md"));
      for (const name of ["notes", "wiki"] as const) {
        cpSync(path.join(snapshotDir, name), path.join(stagedDir, name), {
          recursive: true,
          verbatimSymlinks: true,
          preserveTimestamps: true,
        });
      }

      for (const name of SNAPSHOT_ENTRIES) {
        const live = path.join(this.memDir, name);
        if (pathExists(live)) {
          renameSync(live, path.join(backupDir, name));
          backedUp.push(name);
        }
      }

      for (const name of SNAPSHOT_ENTRIES) {
        renameSync(path.join(stagedDir, name), path.join(this.memDir, name));
        swapped.push(name);
      }
    } catch (err) {
      for (const name of [...swapped].reverse()) {
        removePath(path.join(this.memDir, name));
      }
      for (const name of [...backedUp].reverse()) {
        renameSync(path.join(backupDir, name), path.join(this.memDir, name));
      }
      throw err;
    } finally {
      removeTreeQuietly(stagedDir);
      removeTreeQuietly(backupDir);
    }

    fsyncDir(this.notesDir);
    fsyncDir(this.wikiDir);
    fsyncDir(this.memDir);
  }

  private checkSchemaVersion(): void {
    let raw: string;
    try {
      raw = readFileSync(this.manifestPath, "utf8");
    } catch (err) {
      if (isNodeError(err, "ENOENT")) {
        return;
      }
      throw err;
    }
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch (err) {
      throw new SchemaVersionError(
        `Invalid manifest JSON at ${this.manifestPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      throw new SchemaVersionError(
        `Manifest at ${this.manifestPath} must be a JSON object, got ${typeName(data)}`,
      );
    }
    const version = (data as Record<string, unknown>).schema_version;
    if (typeof version !== "number" || !Number.isInteger(version) || version !== SCHEMA_VERSION) {
      throw new SchemaVersionError(
        `Unsupported schema_version ${JSON.stringify(version) ?? String(version)} in ${this.manifestPath}; expected ${SCHEMA_VERSION}`,
      );
    }
  }
}

function resolveLockOptions(options: FileLockOptions): { timeoutMs: number; staleMs: number } {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_LOCK_STALE_MS;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new Error(`timeoutMs must be a non-negative finite number, got ${timeoutMs}`);
  }
  if (typeof staleMs !== "number" || !Number.isFinite(staleMs) || staleMs <= 0) {
    throw new Error(`staleMs must be a positive finite number, got ${staleMs}`);
  }
  return { timeoutMs, staleMs };
}

function isZombieProcess(pid: number): boolean {
  if (HAS_PROCFS) {
    try {
      const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = raw.lastIndexOf(")");
      const state = closeParen === -1 ? "" : raw.slice(closeParen + 1).trimStart().charAt(0);
      return state === "Z" || state === "X";
    } catch (err) {
      return isNodeError(err, "ENOENT");
    }
  }
  if (process.platform === "win32") {
    return false;
  }
  try {
    const res = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 1_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (res.status !== 0 || typeof res.stdout !== "string") {
      return false;
    }
    return res.stdout.trimStart().startsWith("Z");
  } catch {
    return false;
  }
}

function isProcessAlive(pid: number): boolean {
  if (pid === process.pid) {
    return true;
  }
  try {
    process.kill(pid, 0);
  } catch (err) {
    return !isNodeError(err, "ESRCH");
  }
  return !isZombieProcess(pid);
}

function parseLockRecord(raw: string): LockRecord | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.pid !== "number" ||
      !Number.isInteger(record.pid) ||
      record.pid <= 0
    ) {
      return null;
    }
    return {
      pid: record.pid,
      created_at: typeof record.created_at === "string" ? record.created_at : "",
    };
  } catch {
    return null;
  }
}

function shouldReclaimLock(stat: Stats, raw: string, staleMs: number): boolean {
  const now = Date.now();
  const mtimeAgeMs = Math.max(0, now - stat.mtimeMs);
  const record = parseLockRecord(raw);
  if (record === null) {
    return mtimeAgeMs > staleMs;
  }
  let ageMs = mtimeAgeMs;
  if (record.created_at) {
    const createdMs = Date.parse(record.created_at);
    if (Number.isFinite(createdMs) && createdMs <= now) {
      ageMs = Math.min(mtimeAgeMs, now - createdMs);
    }
  }
  return !isProcessAlive(record.pid) || ageMs > staleMs;
}

function sameFileIdentity(a: Stats, b: Stats): boolean {
  if (a.dev !== b.dev) {
    return false;
  }
  if (a.ino !== 0 || b.ino !== 0) {
    return a.ino === b.ino;
  }
  return a.mtimeMs === b.mtimeMs && a.size === b.size;
}

function tryReclaimLock(lockPath: string, staleMs: number): boolean {
  let observedStat: Stats;
  let observedRaw: string;
  try {
    const before = lstatSync(lockPath);
    if (!before.isFile()) {
      return false;
    }
    observedRaw = readFileSync(lockPath, "utf8");
    const after = lstatSync(lockPath);
    if (!after.isFile() || !sameFileIdentity(before, after)) {
      return false;
    }
    observedStat = after;
  } catch {
    return false;
  }

  if (!shouldReclaimLock(observedStat, observedRaw, staleMs)) {
    return false;
  }

  try {
    const currentStat = lstatSync(lockPath);
    if (!currentStat.isFile() || !sameFileIdentity(observedStat, currentStat)) {
      return false;
    }
    const currentRaw = readFileSync(lockPath, "utf8");
    if (currentRaw !== observedRaw) {
      return false;
    }
    const confirmedStat = lstatSync(lockPath);
    if (!confirmedStat.isFile() || !sameFileIdentity(observedStat, confirmedStat)) {
      return false;
    }
    if (!shouldReclaimLock(confirmedStat, currentRaw, staleMs)) {
      return false;
    }
    unlinkSync(lockPath);
    fsyncDir(path.dirname(lockPath));
    return true;
  } catch {
    return false;
  }
}

function releaseLockFile(lockPath: string, ownedStat: Stats, ownedRaw: string): void {
  try {
    const currentStat = lstatSync(lockPath);
    if (!currentStat.isFile() || !sameFileIdentity(ownedStat, currentStat)) {
      return;
    }
    if (readFileSync(lockPath, "utf8") !== ownedRaw) {
      return;
    }
    const confirmedStat = lstatSync(lockPath);
    if (!confirmedStat.isFile() || !sameFileIdentity(ownedStat, confirmedStat)) {
      return;
    }
    unlinkSync(lockPath);
    fsyncDir(path.dirname(lockPath));
  } catch (err) {
    if (isNodeError(err, "ENOENT")) {
      return;
    }
    throw err;
  }
}

function tryCreateLock(lockPath: string): HeldLock | null {
  let fd: number;
  try {
    fd = openSync(lockPath, "wx", 0o644);
  } catch (err) {
    if (isNodeError(err, "EEXIST")) {
      return null;
    }
    throw err;
  }
  const raw = `${JSON.stringify({ pid: process.pid, created_at: nowIso() })}\n`;
  try {
    writeFileSync(fd, raw, "utf8");
    fsyncSync(fd);
    const stat = fstatSync(fd);
    closeSync(fd);
    fsyncDir(path.dirname(lockPath));
    let released = false;
    return {
      release(): void {
        if (released) {
          return;
        }
        released = true;
        releaseLockFile(lockPath, stat, raw);
      },
    };
  } catch (err) {
    try {
      closeSync(fd);
    } catch {
      // Descriptor may already be closed.
    }
    try {
      unlinkSync(lockPath);
    } catch {
      // Best-effort cleanup of the partially initialized lock.
    }
    throw err;
  }
}

function prepareLockPath(lockPath: string): string {
  if (typeof lockPath !== "string" || !lockPath.trim()) {
    throw new Error("lockPath must be a non-empty path string");
  }
  const resolved = path.resolve(lockPath);
  mkdirSync(path.dirname(resolved), { recursive: true });
  return resolved;
}

function lockTimeoutError(lockPath: string, timeoutMs: number): LockError {
  return new LockError(`Timed out after ${timeoutMs}ms waiting for lock ${lockPath}`);
}

function backoffDelay(attempt: number, remainingMs: number): number {
  const base = Math.min(50, 5 * 2 ** Math.min(attempt, 4));
  const jitter = Math.floor(Math.random() * 5);
  return Math.max(0, Math.min(remainingMs, base + jitter));
}

function sleepSync(ms: number): void {
  if (ms > 0) {
    Atomics.wait(WAIT_ARRAY, 0, 0, ms);
  }
}

function acquireFileLockSync(lockPath: string, options: FileLockOptions): HeldLock {
  const { timeoutMs, staleMs } = resolveLockOptions(options);
  const target = prepareLockPath(lockPath);
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;
  for (;;) {
    const held = tryCreateLock(target);
    if (held !== null) {
      return held;
    }
    if (tryReclaimLock(target, staleMs)) {
      continue;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw lockTimeoutError(target, timeoutMs);
    }
    sleepSync(backoffDelay(attempt, remaining));
    attempt += 1;
  }
}

async function acquireFileLockAsync(
  lockPath: string,
  options: FileLockOptions,
): Promise<HeldLock> {
  const { timeoutMs, staleMs } = resolveLockOptions(options);
  const target = prepareLockPath(lockPath);
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;
  for (;;) {
    const held = tryCreateLock(target);
    if (held !== null) {
      return held;
    }
    if (tryReclaimLock(target, staleMs)) {
      continue;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw lockTimeoutError(target, timeoutMs);
    }
    await sleep(backoffDelay(attempt, remaining));
    attempt += 1;
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as PromiseLike<unknown>).then === "function"
  );
}

/**
 * Synchronous cross-process lock using an atomic `wx` lockfile.
 *
 * Waiting blocks the event loop with `Atomics.wait`, so Node cannot run `exit` handlers or
 * reap child processes until the wait finishes. Unreaped zombie children are detected as dead
 * on Linux (`/proc`) and macOS/BSD (`ps`), but prefer `withFileLockAsync` when the lock may be
 * held by an async task or child process of this process.
 */
export function withFileLock<T>(
  lockPath: string,
  fn: () => T,
  options: FileLockOptions = {},
): T {
  if (typeof fn !== "function") {
    throw new Error("fn must be a function");
  }
  const lock = acquireFileLockSync(lockPath, options);
  let result: T;
  try {
    result = fn();
  } catch (err) {
    lock.release();
    throw err;
  }
  if (isThenable(result)) {
    return Promise.resolve(result).finally(() => {
      lock.release();
    }) as T;
  }
  lock.release();
  return result;
}

export async function withFileLockAsync<T>(
  lockPath: string,
  fn: () => T | Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  if (typeof fn !== "function") {
    throw new Error("fn must be a function");
  }
  const lock = await acquireFileLockAsync(lockPath, options);
  try {
    return await fn();
  } finally {
    lock.release();
  }
}
