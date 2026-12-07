import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { BudgetExceededError, ContextManager } from "./context.js";
import { ACTIVE_STATUSES, AuditValidationError, auditNotes } from "./dream-audit.js";
import { ConsolidateValidationError, consolidateWiki } from "./dream-consolidate.js";
import { curateContext } from "./dream-curate.js";
import { DreamerError, ScriptedDreamer, type Dreamer } from "./llm/index.js";
import { typeName } from "./llm/base.js";
import { nowIso, validateDreamRun, parseDreamRun, type DreamRun } from "./models.js";
import { NoteStore } from "./notes.js";
import {
  LockError,
  MemStore,
  SNAPSHOT_ENTRIES,
  withFileLockAsync,
} from "./store.js";
import { WikiStore } from "./wiki.js";

export const LOCK_FILENAME = ".dream.lock";
export const STAGING_MEM_DIR = "staging";
export const DEFAULT_DREAM_TIMEOUT_MS = 0;
export const DEFAULT_DREAM_STALE_MS = 600_000;

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export class DreamLockError extends LockError {
  constructor(message: string) {
    super(message);
    this.name = "DreamLockError";
  }
}

export interface DreamLockOptions {
  /**
   * Max time to wait for a live dream/rollback holder before throwing DreamLockError.
   * Defaults to 0 (fail fast, matching Python). Waiting uses async backoff and never
   * blocks the event loop.
   */
  timeoutMs?: number;
  /**
   * Age after which a dream lock may be reclaimed even if its PID appears alive.
   * Defaults to 600_000 ms (10 minutes) so long LLM dreams are not reclaimed mid-run.
   */
  staleMs?: number;
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort(compareCodePoints)) {
      sorted[key] = sortKeysDeep(record[key]);
    }
    return sorted;
  }
  return value;
}

function dumpJson(payload: object): string {
  return `${JSON.stringify(sortKeysDeep(payload), null, 2)}\n`;
}

function isNodeError(err: unknown, code: string): boolean {
  return err instanceof Error && (err as NodeJS.ErrnoException).code === code;
}

function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch (err) {
    if (isNodeError(err, "ENOENT")) {
      return null;
    }
    throw err;
  }
}

function statOrNull(target: string): fs.Stats | null {
  try {
    return fs.statSync(target);
  } catch (err) {
    if (isNodeError(err, "ENOENT") || isNodeError(err, "ENOTDIR")) {
      return null;
    }
    throw err;
  }
}

function pathExists(target: string): boolean {
  return lstatOrNull(target) !== null;
}

function removeTreeQuietly(target: string): void {
  try {
    fs.rmSync(target, { recursive: true, force: true });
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
    fs.rmSync(target, { recursive: true, force: true });
  } else {
    fs.unlinkSync(target);
  }
}

function fsyncDir(directory: string): void {
  if (process.platform === "win32") {
    return;
  }
  let fd: number;
  try {
    fd = fs.openSync(directory, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0));
  } catch {
    return;
  }
  try {
    fs.fsyncSync(fd);
  } catch {
    // Some POSIX filesystems reject fsync on directory descriptors (e.g. EINVAL).
  } finally {
    fs.closeSync(fd);
  }
}

function compareCodePoints(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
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

function newRunId(store: MemStore): string {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  for (;;) {
    const candidate = `run-${stamp}-${randomBytes(3).toString("hex")}`;
    if (
      !pathExists(path.join(store.runsDir, `${candidate}.json`)) &&
      !pathExists(path.join(store.snapshotsDir, candidate))
    ) {
      return candidate;
    }
  }
}

async function withDreamLock<T>(
  store: MemStore,
  options: DreamLockOptions,
  fn: () => Promise<T>,
): Promise<T> {
  const lockPath = path.join(store.memDir, LOCK_FILENAME);
  const timeoutMs = options.timeoutMs ?? DEFAULT_DREAM_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_DREAM_STALE_MS;
  try {
    return await withFileLockAsync(lockPath, fn, { timeoutMs, staleMs });
  } catch (err) {
    if (err instanceof LockError && !(err instanceof DreamLockError)) {
      throw new DreamLockError(
        `Another dream or rollback is in progress (lockfile ${lockPath} exists)`,
      );
    }
    throw err;
  }
}

function buildStagingStore(store: MemStore, stagingRoot: string): MemStore {
  const stagingStore = new MemStore(stagingRoot, STAGING_MEM_DIR);
  fs.copyFileSync(store.configPath, stagingStore.configPath);
  if (statOrNull(store.memoryPath)?.isFile()) {
    fs.copyFileSync(store.memoryPath, stagingStore.memoryPath);
  }
  for (const name of ["transcripts", "notes", "wiki"] as const) {
    const source = path.join(store.memDir, name);
    if (statOrNull(source)?.isDirectory()) {
      fs.cpSync(source, path.join(stagingStore.memDir, name), {
        recursive: true,
        verbatimSymlinks: true,
        preserveTimestamps: true,
      });
    }
  }
  return stagingStore;
}

function swapMutableLayers(store: MemStore, stagingStore: MemStore): void {
  const commitStaging = fs.mkdtempSync(path.join(store.memDir, ".dream-commit-"));
  const commitBackup = fs.mkdtempSync(path.join(store.memDir, ".dream-backup-"));
  const backedUp: string[] = [];
  const swapped: string[] = [];
  try {
    for (const name of SNAPSHOT_ENTRIES) {
      const source = path.join(stagingStore.memDir, name);
      const target = path.join(commitStaging, name);
      if (statOrNull(source)?.isDirectory()) {
        fs.cpSync(source, target, {
          recursive: true,
          verbatimSymlinks: true,
          preserveTimestamps: true,
        });
      } else {
        fs.copyFileSync(source, target);
      }
    }

    for (const name of SNAPSHOT_ENTRIES) {
      const live = path.join(store.memDir, name);
      if (pathExists(live)) {
        fs.renameSync(live, path.join(commitBackup, name));
        backedUp.push(name);
      }
    }

    for (const name of SNAPSHOT_ENTRIES) {
      fs.renameSync(path.join(commitStaging, name), path.join(store.memDir, name));
      swapped.push(name);
    }
  } catch (err) {
    for (const name of [...swapped].reverse()) {
      removePath(path.join(store.memDir, name));
    }
    for (const name of [...backedUp].reverse()) {
      fs.renameSync(path.join(commitBackup, name), path.join(store.memDir, name));
    }
    throw err;
  } finally {
    removeTreeQuietly(commitStaging);
    removeTreeQuietly(commitBackup);
  }

  fsyncDir(store.notesDir);
  fsyncDir(store.wikiDir);
  fsyncDir(store.memDir);
}

function stageByName(stages: Record<string, unknown>[], name: string): Record<string, unknown> {
  return stages.find((stage) => stage.name === name) ?? {};
}

function isRetryableStageError(err: unknown): err is Error {
  return (
    err instanceof AuditValidationError ||
    err instanceof ConsolidateValidationError ||
    err instanceof BudgetExceededError ||
    err instanceof DreamerError
  );
}

function previousErrorsFor(err: Error): Record<string, unknown>[] {
  if (err instanceof AuditValidationError || err instanceof ConsolidateValidationError) {
    return err.errors.map((error) => ({ ...error }));
  }
  if (err instanceof BudgetExceededError) {
    return [{ code: "budget_exceeded", message: err.message, usage: { ...err.usage } }];
  }
  return [{ code: "stage_validation_failed", message: err.message }];
}

async function runStageWithRepair<T>(
  stagingStore: MemStore,
  dreamer: Dreamer,
  stageFn: (store: MemStore, dreamer: Dreamer) => Promise<T>,
): Promise<T> {
  if (dreamer instanceof ScriptedDreamer) {
    return stageFn(stagingStore, dreamer);
  }

  let completeJsonThrew = false;
  const firstAttempt: Dreamer = {
    async completeJson(stage, payload) {
      try {
        return await dreamer.completeJson(stage, payload);
      } catch (err) {
        completeJsonThrew = true;
        throw err;
      }
    },
  };

  try {
    return await stageFn(stagingStore, firstAttempt);
  } catch (err) {
    if (completeJsonThrew || !isRetryableStageError(err)) {
      throw err;
    }
    const previousErrors = previousErrorsFor(err);
    const repairAttempt: Dreamer = {
      completeJson: (stage, payload) =>
        dreamer.completeJson(stage, { ...payload, previous_errors: previousErrors }),
    };
    return await stageFn(stagingStore, repairAttempt);
  }
}

function intField(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  return typeof value === "number" && Number.isInteger(value) ? value : 0;
}

function collectCounts(store: MemStore, stages: Record<string, unknown>[]): Record<string, number> {
  const notes = new NoteStore(store).list();
  const pages = new WikiStore(store).list();
  const context = new ContextManager(store);
  const usage = context.measure(context.load(false));
  const audit = stageByName(stages, "audit");
  const consolidate = stageByName(stages, "consolidate");
  const curate = stageByName(stages, "curate");
  const demoted = Array.isArray(curate.demoted) ? curate.demoted.length : 0;
  const curatedWiki = Array.isArray(curate.wiki_upserted) ? curate.wiki_upserted.length : 0;
  return {
    notes: notes.length,
    notes_active: notes.filter((note) => ACTIVE_STATUSES.has(note.status)).length,
    notes_verified: notes.filter((note) => note.status === "verified").length,
    notes_unverified: notes.filter((note) => note.status === "unverified").length,
    notes_stale: notes.filter((note) => note.status === "stale").length,
    notes_checked: intField(audit, "checked"),
    notes_corrected: intField(audit, "corrected"),
    notes_archived: intField(consolidate, "notes_archived"),
    notes_demoted: demoted,
    wiki_pages: pages.length,
    wiki_upserted: intField(consolidate, "pages_upserted") + curatedWiki,
    links_repaired: intField(consolidate, "links_repaired"),
    memory_lines: usage.lines,
    memory_bytes: usage.bytes,
  };
}

function readRunReport(reportPath: string): DreamRun {
  let data: unknown;
  try {
    const raw = UTF8_DECODER.decode(fs.readFileSync(reportPath));
    data = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Corrupt dream run report ${reportPath}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  return parseDreamRun(data);
}

export function listDreamRuns(store: MemStore): DreamRun[] {
  if (!(store instanceof MemStore)) {
    throw new Error(`store must be a MemStore, got ${typeName(store)}`);
  }
  const directory = store.runsDir;
  if (!statOrNull(directory)?.isDirectory()) {
    return [];
  }
  const runs: DreamRun[] = [];
  for (const name of fs.readdirSync(directory)) {
    if (!name.endsWith(".json")) {
      continue;
    }
    const fullPath = path.join(directory, name);
    const stat = lstatOrNull(fullPath);
    if (stat === null || stat.isSymbolicLink() || !stat.isFile()) {
      continue;
    }
    runs.push(readRunReport(fullPath));
  }
  runs.sort((a, b) => {
    const byTime = compareCodePoints(a.started_at, b.started_at);
    return byTime !== 0 ? byTime : compareCodePoints(a.run_id, b.run_id);
  });
  return runs;
}

export async function runDream(
  store: MemStore,
  dreamer: Dreamer,
  options: DreamLockOptions = {},
): Promise<DreamRun> {
  if (!(store instanceof MemStore)) {
    throw new Error(`store must be a MemStore, got ${typeName(store)}`);
  }
  if (
    typeof dreamer !== "object" ||
    dreamer === null ||
    typeof (dreamer as Dreamer).completeJson !== "function"
  ) {
    throw new Error("dreamer must provide a callable completeJson(stage, payload)");
  }

  return withDreamLock(store, options, async () => {
    const startedAt = nowIso();
    const beforeMemoryMd = new ContextManager(store).load(false);
    const runId = newRunId(store);
    const stages: Record<string, unknown>[] = [];
    const actions: Record<string, unknown>[] = [];
    let stagingRoot: string | null = null;
    let snapshotCreated = false;
    let committed = false;

    try {
      store.createSnapshot(runId);
      snapshotCreated = true;

      stagingRoot = fs.mkdtempSync(path.join(store.memDir, ".dream-staging-"));
      const stagingStore = buildStagingStore(store, stagingRoot);

      let stageStart = performance.now();
      const auditResult = await runStageWithRepair(stagingStore, dreamer, auditNotes);
      stages.push({
        name: "audit",
        status: "completed",
        duration_ms: Math.round((performance.now() - stageStart) * 1000) / 1000,
        ...auditResult.toDict(),
      });
      for (const item of auditResult.items) {
        actions.push({ stage: "audit", op: "correct_note", ...item });
      }

      stageStart = performance.now();
      const consolidateResult = await runStageWithRepair(stagingStore, dreamer, consolidateWiki);
      stages.push({
        name: "consolidate",
        status: "completed",
        duration_ms: Math.round((performance.now() - stageStart) * 1000) / 1000,
        ...consolidateResult.toDict(),
      });
      for (const item of consolidateResult.items) {
        actions.push({ stage: "consolidate", ...item });
      }

      stageStart = performance.now();
      const curateResult = await runStageWithRepair(stagingStore, dreamer, curateContext);
      stages.push({
        name: "curate",
        status: "completed",
        duration_ms: Math.round((performance.now() - stageStart) * 1000) / 1000,
        ...curateResult.toDict(),
      });
      actions.push({
        stage: "curate",
        op: "curate_memory",
        promoted: [...curateResult.promoted],
        demoted: [...curateResult.demoted],
        wiki_upserted: [...curateResult.wiki_upserted],
      });

      const stagingContext = new ContextManager(stagingStore);
      const afterMemoryMd = stagingContext.load(true);
      const broken = stagingContext.brokenLinks();
      if (broken.length > 0) {
        throw new DreamerError(`Staged MEMORY.md contains broken wiki links: ${broken.join(", ")}`);
      }
      const bloatCheck = new WikiStore(stagingStore).bloatCheck();

      swapMutableLayers(store, stagingStore);
      committed = true;

      const run = validateDreamRun({
        run_id: runId,
        status: "completed",
        started_at: startedAt,
        finished_at: nowIso(),
        stages,
        counts: collectCounts(store, stages),
        before_memory_md: beforeMemoryMd,
        after_memory_md: afterMemoryMd,
        bloat_check: bloatCheck,
        snapshot_id: runId,
        error: null,
        rolled_back_at: null,
        actions,
      });
      try {
        MemStore.atomicWriteText(path.join(store.runsDir, `${runId}.json`), dumpJson(run));
      } catch (err) {
        store.restoreSnapshot(runId);
        committed = false;
        throw err;
      }
      return run;
    } finally {
      if (stagingRoot !== null) {
        removeTreeQuietly(stagingRoot);
      }
      if (snapshotCreated && !committed) {
        removeTreeQuietly(store.snapshotPath(runId));
      }
    }
  });
}

export async function rollbackDream(
  store: MemStore,
  runId: string,
  options: DreamLockOptions = {},
): Promise<DreamRun> {
  if (!(store instanceof MemStore)) {
    throw new Error(`store must be a MemStore, got ${typeName(store)}`);
  }
  store.snapshotPath(runId);

  return withDreamLock(store, options, async () => {
    const reportPath = path.join(store.runsDir, `${runId}.json`);
    let run: DreamRun | null = null;
    if (statOrNull(reportPath)?.isFile()) {
      run = readRunReport(reportPath);
      if (run.status === "rolled_back") {
        throw new Error(`Dream run ${JSON.stringify(runId)} has already been rolled back`);
      }
    }

    store.restoreSnapshot(runId);

    const rolledBackAt = nowIso();
    const updated: DreamRun =
      run === null
        ? parseDreamRun({
            run_id: runId,
            status: "rolled_back",
            started_at: nowIso(),
            finished_at: rolledBackAt,
            snapshot_id: runId,
          })
        : {
            ...run,
            status: "rolled_back",
            rolled_back_at: rolledBackAt,
          };
    updated.actions = [
      ...updated.actions,
      {
        op: "rollback",
        snapshot_id: updated.snapshot_id ?? runId,
        rolled_back_at: rolledBackAt,
      },
    ];
    const validated = validateDreamRun(updated);
    MemStore.atomicWriteText(reportPath, dumpJson(validated));
    return validated;
  });
}
