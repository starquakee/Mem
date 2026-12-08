import { ContextManager, extractLinks, type BudgetUsage } from "./context.js";
import { ACTIVE_STATUSES } from "./dream-audit.js";
import {
  noteRepresented,
  primarySlug,
  splitRelatedLines,
  titleForSlug,
  validatePages,
  validateProposedLinks,
  type ConsolidateError,
  type ValidatedPage,
} from "./dream-consolidate.js";
import { pyStrip } from "./frontmatter.js";
import { DreamerError, ScriptedDreamer, type Dreamer } from "./llm/index.js";
import { describeValue, isPlainObject, typeName } from "./llm/base.js";
import type { MemoryNote, WikiPage } from "./models.js";
import { NoteStore } from "./notes.js";
import type { MemStore } from "./store.js";
import { TranscriptStore } from "./transcripts.js";
import { INDEX_SLUG, summarizeBody, WikiStore } from "./wiki.js";

export const DEFAULT_MAX_LINES = 200;
export const DEFAULT_MAX_BYTES = 25600;
export const VERIFIED_WEIGHT = 100.0;
export const USE_COUNT_WEIGHT = 10.0;
export const RECENCY_WEIGHT = 5.0;
export const CITATION_WEIGHT = 2.0;
export const WIKI_BASE_SCORE = 20.0;
export const MAX_SUMMARY_CHARS = 160;
export const MAX_LINE_CITATIONS = 3;
export const SECONDS_PER_DAY = 86400.0;
export const EXTERNAL_MAX_CANDIDATES = 100;
export const EXTERNAL_MAX_WIKI_PAGES = 100;
export const EXTERNAL_WIKI_BODY_MAX_CHARS = 500;

export const CURATE_INSTRUCTIONS =
  "Curate a bounded MEMORY.md index from scored candidates. Return " +
  '{"memory_md": "...", "promoted": ["..."], "demoted": ["note-..."], ' +
  '"wiki_pages": [{"slug", "title", "body", "source_notes", "source_events"}]}. ' +
  "Promote high-value verified rules/summaries and one-line '- [[slug]] — <summary>' " +
  "pointers within max_context_lines and max_context_bytes (UTF-8). Demote overflow or " +
  "verbose details into existing/new wiki pages listed in wiki_pages so nothing is lost. " +
  "Every [[slug]] link in memory_md must resolve to an existing or proposed wiki page.";

const PY_WHITESPACE_SPLIT_RE =
  /[\u0009-\u000d\u001c-\u001f\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/;
const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(?:([+-])(\d{2}):?(\d{2}))?)?$/;

export interface CurateResultOptions {
  candidates: number;
  promoted?: string[];
  demoted?: string[];
  wiki_upserted?: string[];
  memory_md?: string;
  usage?: BudgetUsage | null;
}

export interface CurateResultDict {
  candidates: number;
  promoted: string[];
  demoted: string[];
  wiki_upserted: string[];
  memory_md: string;
  usage: BudgetUsage | null;
}

export type NotesById =
  | ReadonlyMap<string, Record<string, unknown>>
  | Readonly<Record<string, Record<string, unknown>>>;

export interface ScoreCandidateOptions {
  referenceTime?: number | Date | null;
  notesById?: NotesById | null;
}

export interface CurateCandidate extends Record<string, unknown> {
  id: string;
  kind: "note" | "wiki";
  status: string;
  body: string;
  tags?: string[];
  slug?: string;
  title?: string;
  summary?: string;
  use_count: number;
  citation_count: number;
  source_notes: string[];
  source_events: string[];
  created_at?: string;
  updated_at: string;
  score?: number;
}

export interface CuratePayload extends Record<string, unknown> {
  instructions: string;
  current_memory_md: string;
  budget: {
    max_context_lines: number;
    max_context_bytes: number;
  };
  candidates: CurateCandidate[];
  all_notes: CurateCandidate[];
  wiki_pages: Record<string, unknown>[];
}

function isValidBudgetUsage(value: unknown): value is BudgetUsage {
  if (!isPlainObject(value)) {
    return false;
  }
  const counters = [value.lines, value.bytes, value.estimated_tokens];
  if (
    !counters.every(
      (counter) => typeof counter === "number" && Number.isInteger(counter) && counter >= 0,
    )
  ) {
    return false;
  }
  if (
    typeof value.within_lines !== "boolean" ||
    typeof value.within_bytes !== "boolean" ||
    typeof value.within_budget !== "boolean"
  ) {
    return false;
  }
  return value.within_budget === (value.within_lines && value.within_bytes);
}

export class CurateResult {
  readonly candidates: number;
  readonly promoted: string[];
  readonly demoted: string[];
  readonly wiki_upserted: string[];
  readonly memory_md: string;
  readonly usage: BudgetUsage | null;

  constructor(options: CurateResultOptions) {
    if (!isPlainObject(options)) {
      throw new Error(`CurateResult options must be a mapping, got ${typeName(options)}`);
    }
    if (
      typeof options.candidates !== "number" ||
      !Number.isInteger(options.candidates) ||
      options.candidates < 0
    ) {
      throw new Error(`candidates must be a non-negative int, got ${describeValue(options.candidates)}`);
    }
    for (const name of ["promoted", "demoted", "wiki_upserted"] as const) {
      const value: unknown = options[name] === undefined ? [] : options[name];
      if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
        throw new Error(`${name} must be a list of strings`);
      }
    }
    const memoryMd: unknown = options.memory_md === undefined ? "" : options.memory_md;
    if (typeof memoryMd !== "string") {
      throw new Error("memory_md must be a str");
    }
    const usage: unknown = options.usage === undefined ? null : options.usage;
    if (usage !== null && !isValidBudgetUsage(usage)) {
      throw new Error("usage must be a BudgetUsage or None");
    }
    this.candidates = options.candidates;
    this.promoted = [...(options.promoted ?? [])];
    this.demoted = [...(options.demoted ?? [])];
    this.wiki_upserted = [...(options.wiki_upserted ?? [])];
    this.memory_md = memoryMd;
    this.usage = usage === null ? null : { ...(usage as BudgetUsage) };
  }

  toDict(): CurateResultDict {
    return {
      candidates: this.candidates,
      promoted: [...this.promoted],
      demoted: [...this.demoted],
      wiki_upserted: [...this.wiki_upserted],
      memory_md: this.memory_md,
      usage: this.usage === null ? null : { ...this.usage },
    };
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

function parseTimestampUs(value: unknown): bigint | null {
  if (typeof value !== "string" || !pyStrip(value)) {
    return null;
  }
  let text = pyStrip(value);
  if (text.endsWith("Z") || text.endsWith("z")) {
    text = `${text.slice(0, -1)}+00:00`;
  }
  const match = ISO_TIMESTAMP_RE.exec(text);
  if (match === null) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = match[4] === undefined ? 0 : Number(match[4]);
  const minute = match[5] === undefined ? 0 : Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > new Date(Date.UTC(year, month, 0)).getUTCDate() ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }
  const micros = match[7] === undefined ? 0 : Number(match[7].padEnd(6, "0"));
  const baseMs = Date.UTC(year, month - 1, day, hour, minute, second, 0);
  const totalUs = BigInt(baseMs) * 1000n + BigInt(micros);
  if (match[8] === undefined) {
    return totalUs;
  }
  const offsetHours = Number(match[9]);
  const offsetMinutes = Number(match[10]);
  if (offsetHours > 23 || offsetMinutes > 59) {
    return null;
  }
  const offsetUs = BigInt((offsetHours * 60 + offsetMinutes) * 60) * 1_000_000n;
  return match[8] === "+" ? totalUs - offsetUs : totalUs + offsetUs;
}

function recencyScoreUs(updatedAt: unknown, referenceUs: bigint | null): number {
  const parsed = parseTimestampUs(updatedAt);
  if (parsed === null || referenceUs === null) {
    return 0.0;
  }
  const diffUs = referenceUs > parsed ? Number(referenceUs - parsed) : 0.0;
  const ageDays = diffUs / 1_000_000 / SECONDS_PER_DAY;
  return RECENCY_WEIGHT / (1.0 + ageDays);
}

function referenceTimeUs(timestamps: Iterable<unknown>): bigint | null {
  let maxUs: bigint | null = null;
  for (const item of timestamps) {
    const parsed = parseTimestampUs(item);
    if (parsed !== null && (maxUs === null || parsed > maxUs)) {
      maxUs = parsed;
    }
  }
  return maxUs;
}

function resolveReferenceUs(reference: number | Date | null | undefined): bigint | null {
  if (reference === undefined || reference === null) {
    return null;
  }
  if (reference instanceof Date) {
    const ms = reference.getTime();
    return Number.isFinite(ms) ? BigInt(Math.trunc(ms)) * 1000n : null;
  }
  if (typeof reference === "number" && Number.isFinite(reference)) {
    const wholeMs = Math.trunc(reference);
    const fracUs = Math.round((reference - wholeMs) * 1000);
    return BigInt(wholeMs) * 1000n + BigInt(fracUs);
  }
  return null;
}

function isReadonlyMap(
  value: NotesById,
): value is ReadonlyMap<string, Record<string, unknown>> {
  return typeof (value as ReadonlyMap<string, Record<string, unknown>>).get === "function";
}

function lookupNote(
  notesById: NotesById,
  noteId: string,
): Record<string, unknown> | undefined {
  if (isReadonlyMap(notesById)) {
    return notesById.get(noteId);
  }
  return Object.hasOwn(notesById, noteId) ? notesById[noteId] : undefined;
}

function toScore(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" || typeof value === "boolean") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function scoreCandidateWithReferenceUs(
  candidate: Record<string, unknown>,
  referenceUs: bigint | null,
  notesById: NotesById,
): number {
  if (!isPlainObject(candidate)) {
    throw new Error(`candidate must be a mapping, got ${typeName(candidate)}`);
  }
  const rawNotes = Array.isArray(candidate.source_notes) ? candidate.source_notes : [];
  const rawEvents = Array.isArray(candidate.source_events) ? candidate.source_events : [];

  let verified: boolean;
  let useCount: number;
  let citations: number;
  let base: number;

  if (candidate.kind === "wiki") {
    const sourceNotes = rawNotes
      .filter((nid): nid is string => typeof nid === "string")
      .map((nid) => lookupNote(notesById, nid))
      .filter((note): note is Record<string, unknown> => note !== undefined);
    verified = sourceNotes.some((note) => note.status === "verified");
    useCount = sourceNotes.reduce(
      (sum, note) =>
        typeof note.use_count === "number" && Number.isInteger(note.use_count)
          ? sum + note.use_count
          : sum,
      0,
    );
    citations = rawNotes.length + rawEvents.length;
    base = WIKI_BASE_SCORE;
  } else {
    verified = candidate.status === "verified";
    const rawUse = candidate.use_count === undefined ? 0 : candidate.use_count;
    useCount = typeof rawUse === "number" && Number.isInteger(rawUse) ? rawUse : 0;
    citations = rawEvents.length;
    base = 0.0;
  }

  return (
    base +
    (verified ? VERIFIED_WEIGHT : 0.0) +
    USE_COUNT_WEIGHT * Math.max(0, useCount) +
    CITATION_WEIGHT * citations +
    recencyScoreUs(candidate.updated_at, referenceUs)
  );
}

export function scoreCandidate(
  candidate: Record<string, unknown>,
  options: ScoreCandidateOptions = {},
): number {
  return scoreCandidateWithReferenceUs(
    candidate,
    resolveReferenceUs(options.referenceTime),
    options.notesById ?? {},
  );
}

function collapseWhitespace(text: string): string {
  return text.split(PY_WHITESPACE_SPLIT_RE).filter(Boolean).join(" ");
}

function rstripWhitespace(text: string): string {
  return text.replace(/[\u0009-\u000d\u001c-\u001f\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/, "");
}

function oneLine(text: string, maxChars = MAX_SUMMARY_CHARS): string {
  const collapsed = collapseWhitespace(text);
  const chars = Array.from(collapsed);
  if (chars.length <= maxChars) {
    return collapsed;
  }
  if (maxChars <= 1) {
    return chars.slice(0, Math.max(0, maxChars)).join("");
  }
  let cut = chars.slice(0, maxChars).lastIndexOf(" ");
  if (cut < Math.floor(maxChars / 2)) {
    cut = maxChars - 1;
  }
  return `${rstripWhitespace(chars.slice(0, cut).join(""))}…`;
}

function fits(lines: readonly string[], maxLines: number, maxBytes: number): boolean {
  if (lines.length > maxLines) {
    return false;
  }
  let totalBytes = 0;
  for (const line of lines) {
    totalBytes += Buffer.byteLength(line, "utf8") + 1;
  }
  return totalBytes <= maxBytes;
}

function positiveInt(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value;
  }
  return fallback;
}

function ruleLine(note: Record<string, unknown>): [string, string, boolean] {
  const noteId = String(note.id);
  const body = typeof note.body === "string" ? note.body : String(note.body ?? "");
  const collapsed = collapseWhitespace(body);
  const shortened = Array.from(collapsed).length > MAX_SUMMARY_CHARS;
  const summary = oneLine(collapsed);
  const slug = primarySlug(note);
  if (shortened) {
    return [`- ${summary} ([[${slug}]])`, slug, true];
  }
  const rawEvents = note.source_events;
  const events = Array.isArray(rawEvents)
    ? rawEvents.filter((event): event is string => typeof event === "string" && Boolean(pyStrip(event)))
    : [];
  const citations = [noteId, ...events.slice(0, MAX_LINE_CITATIONS)].join(", ");
  return [`- ${summary} (${citations})`, slug, false];
}

function wikiPointer(slug: string, body: string): string {
  const summary = oneLine(summarizeBody(body));
  if (summary) {
    return `- [[${slug}]] — ${summary}`;
  }
  return `- [[${slug}]]`;
}

function demoteToWiki(
  notes: Iterable<Record<string, unknown>>,
  existingPages: ReadonlyMap<string, Record<string, unknown>>,
): Map<string, Record<string, unknown>> {
  const groups = new Map<string, Record<string, unknown>[]>();
  for (const note of notes) {
    const slug = primarySlug(note);
    const group = groups.get(slug);
    if (group === undefined) {
      groups.set(slug, [note]);
    } else {
      group.push(note);
    }
  }

  const updates = new Map<string, Record<string, unknown>>();
  for (const slug of [...groups.keys()].sort(compareCodePoints)) {
    const groupNotes = groups.get(slug) ?? [];
    const prior = existingPages.get(slug);
    const priorTitle = prior?.title;
    const title =
      prior !== undefined && typeof priorTitle === "string" && pyStrip(priorTitle)
        ? priorTitle
        : titleForSlug(slug);
    let baseBody: string;
    let priorRelated: string[];
    if (prior !== undefined && typeof prior.body === "string") {
      [baseBody, priorRelated] = splitRelatedLines(prior.body);
    } else {
      baseBody = `# ${titleForSlug(slug)}`;
      priorRelated = [];
    }
    const mergedNotes: string[] = [];
    if (Array.isArray(prior?.source_notes)) {
      for (const item of prior.source_notes) {
        if (typeof item === "string" && pyStrip(item)) {
          mergedNotes.push(item);
        }
      }
    }
    const mergedEvents: string[] = [];
    if (Array.isArray(prior?.source_events)) {
      for (const item of prior.source_events) {
        if (typeof item === "string" && pyStrip(item)) {
          mergedEvents.push(item);
        }
      }
    }
    const known = new Set(mergedNotes);
    const additions: string[] = [];
    for (const note of groupNotes) {
      const noteId = String(note.id);
      const rawEvents = note.source_events;
      const events = Array.isArray(rawEvents)
        ? rawEvents.filter(
            (event): event is string => typeof event === "string" && Boolean(pyStrip(event)),
          )
        : [];
      for (const event of events) {
        if (!mergedEvents.includes(event)) {
          mergedEvents.push(event);
        }
      }
      if (!known.has(noteId)) {
        known.add(noteId);
        mergedNotes.push(noteId);
        const citations = [noteId, ...events].join(", ");
        const noteBody = pyStrip(typeof note.body === "string" ? note.body : String(note.body));
        additions.push(`## ${noteId}\n${noteBody}\n\nSources: ${citations}`);
      }
    }
    if (additions.length === 0 && prior !== undefined) {
      continue;
    }
    const parts = baseBody ? [baseBody] : [];
    parts.push(...additions, ...priorRelated);
    const priorUpdated = prior?.updated_at;
    let updatedAt: string | null;
    if (typeof priorUpdated === "string" && pyStrip(priorUpdated)) {
      updatedAt = priorUpdated;
    } else {
      const noteTimestamps = groupNotes
        .map((note) => note.updated_at)
        .filter((ts): ts is string => typeof ts === "string" && Boolean(pyStrip(ts)));
      updatedAt =
        noteTimestamps.length > 0 ? noteTimestamps.sort(compareCodePoints)[noteTimestamps.length - 1] : null;
    }
    const update: Record<string, unknown> = {
      slug,
      title: pyStrip(title),
      body: parts.join("\n\n"),
      source_notes: mergedNotes,
      source_events: mergedEvents,
    };
    if (updatedAt !== null) {
      update.updated_at = updatedAt;
    }
    updates.set(slug, update);
  }
  return updates;
}

function compareScored(a: Record<string, unknown>, b: Record<string, unknown>): number {
  const scoreDiff = toScore(b.score) - toScore(a.score);
  if (scoreDiff !== 0) {
    return scoreDiff;
  }
  return compareCodePoints(String(a.id), String(b.id));
}

export function deterministicCurate(payload: Record<string, unknown>): Record<string, unknown> {
  if (!isPlainObject(payload)) {
    throw new Error(`payload must be a dict, got ${typeName(payload)}`);
  }
  const rawCandidates: unknown = payload.candidates === undefined ? [] : payload.candidates;
  if (!Array.isArray(rawCandidates)) {
    throw new Error(`payload 'candidates' must be a list, got ${typeName(rawCandidates)}`);
  }
  const currentMemory =
    typeof payload.current_memory_md === "string" ? payload.current_memory_md : "";

  const candidates = rawCandidates.filter(
    (item): item is Record<string, unknown> => isPlainObject(item) && typeof item.id === "string",
  );
  if (candidates.length === 0) {
    return { memory_md: currentMemory, promoted: [], demoted: [] };
  }

  const budget = isPlainObject(payload.budget) ? payload.budget : {};
  const maxLines = positiveInt(budget.max_context_lines, DEFAULT_MAX_LINES);
  const maxBytes = positiveInt(budget.max_context_bytes, DEFAULT_MAX_BYTES);

  const rankedNotes = candidates.filter((item) => item.kind === "note").sort(compareScored);
  const rankedWiki = candidates.filter((item) => item.kind === "wiki").sort(compareScored);
  const verifiedNotes = rankedNotes.filter((item) => item.status === "verified");
  const unverifiedNotes = rankedNotes.filter((item) => item.status !== "verified");

  const existingPages = new Map<string, Record<string, unknown>>();
  const rawPages: unknown = payload.wiki_pages === undefined ? [] : payload.wiki_pages;
  if (Array.isArray(rawPages)) {
    for (const page of rawPages) {
      if (isPlainObject(page) && typeof page.slug === "string") {
        existingPages.set(page.slug, page);
      }
    }
  }

  const promoted: string[] = [];
  const demoted: string[] = unverifiedNotes.map((note) => String(note.id));
  const toDemote: Record<string, unknown>[] = [...unverifiedNotes];

  let lines: string[] = [];
  const header = ["# Memory Index"];
  if (fits(header, maxLines, maxBytes)) {
    lines = header;
  }

  if (verifiedNotes.length > 0 && lines.length > 0) {
    const ruleBlock = [...lines, "", "## Rules"];
    const acceptedRules: string[] = [];
    for (const note of verifiedNotes) {
      const [line, , shortened] = ruleLine(note);
      if (shortened) {
        toDemote.push(note);
      }
      const candidateBlock = [...ruleBlock, ...acceptedRules, line];
      if (fits(candidateBlock, maxLines, maxBytes)) {
        acceptedRules.push(line);
        promoted.push(String(note.id));
      } else {
        if (!shortened) {
          toDemote.push(note);
        }
        demoted.push(String(note.id));
      }
    }
    if (acceptedRules.length > 0) {
      lines = [...ruleBlock, ...acceptedRules];
    }
  }

  const wikiUpdates = demoteToWiki(toDemote, existingPages);
  const pages = new Map<string, Record<string, unknown>>([...existingPages, ...wikiUpdates]);
  const wikiScores = new Map<string, number>();
  for (const item of rankedWiki) {
    const id = String(item.id);
    if (id.startsWith("wiki:")) {
      wikiScores.set(id, toScore(item.score));
    }
  }
  const notesById = new Map<string, Record<string, unknown>>();
  const rawAllNotes: unknown = payload.all_notes === undefined ? [] : payload.all_notes;
  if (Array.isArray(rawAllNotes)) {
    for (const item of rawAllNotes) {
      if (isPlainObject(item) && typeof item.id === "string") {
        notesById.set(String(item.id), item);
      }
    }
  }
  for (const item of rankedNotes) {
    notesById.set(String(item.id), item);
  }
  const reference = referenceTimeUs(candidates.map((item) => item.updated_at));

  const pageScore = (slug: string, page: Record<string, unknown>): number => {
    const wikiId = `wiki:${slug}`;
    if (wikiScores.has(wikiId) && !wikiUpdates.has(slug)) {
      return wikiScores.get(wikiId) ?? 0;
    }
    const merged = { ...page, kind: "wiki", updated_at: page.updated_at };
    return scoreCandidateWithReferenceUs(merged, reference, notesById);
  };

  const orderedPages = [...pages.entries()].sort((a, b) => {
    const diff = pageScore(b[0], b[1]) - pageScore(a[0], a[1]);
    return diff !== 0 ? diff : compareCodePoints(a[0], b[0]);
  });
  if (orderedPages.length > 0 && fits([...lines, "", "## Wiki"], maxLines, maxBytes)) {
    const wikiBlock = [...lines, "", "## Wiki"];
    const acceptedPointers: string[] = [];
    for (const [slug, page] of orderedPages) {
      const body = page.body === undefined ? "" : page.body;
      if (typeof body !== "string") {
        continue;
      }
      const pointer = wikiPointer(slug, body);
      if (fits([...wikiBlock, ...acceptedPointers, pointer], maxLines, maxBytes)) {
        acceptedPointers.push(pointer);
        promoted.push(`wiki:${slug}`);
      }
    }
    if (acceptedPointers.length > 0) {
      lines = [...wikiBlock, ...acceptedPointers];
    }
  }

  const memoryMd = lines.length > 0 ? `${lines.join("\n")}\n` : "";
  return {
    memory_md: memoryMd,
    promoted,
    demoted,
    wiki_pages: [...wikiUpdates.values()],
  };
}

function noteToCandidate(note: MemoryNote): CurateCandidate {
  return {
    id: note.id,
    kind: "note",
    status: note.status,
    body: note.body,
    tags: [...note.tags],
    use_count: note.use_count,
    citation_count: note.source_events.length,
    source_notes: [],
    source_events: [...note.source_events],
    created_at: note.created_at,
    updated_at: note.updated_at,
  };
}

function pageToCandidate(page: WikiPage): CurateCandidate {
  return {
    id: `wiki:${page.slug}`,
    kind: "wiki",
    slug: page.slug,
    title: page.title,
    summary: summarizeBody(page.body),
    body: page.body,
    status: "verified",
    use_count: 0,
    citation_count: page.source_notes.length + page.source_events.length,
    source_notes: [...page.source_notes],
    source_events: [...page.source_events],
    updated_at: page.updated_at,
  };
}

function pageToPayload(page: WikiPage): Record<string, unknown> {
  return {
    slug: page.slug,
    title: page.title,
    body: page.body,
    source_notes: [...page.source_notes],
    source_events: [...page.source_events],
    updated_at: page.updated_at,
  };
}

function truncateCodePoints(text: string, maxChars: number): string {
  const chars = Array.from(text);
  return chars.length <= maxChars ? text : chars.slice(0, maxChars).join("");
}

function stringIdList(raw: unknown, fieldName: string): string[] {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new DreamerError(`Curate response ${describeValue(fieldName)} must be a list`);
  }
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && pyStrip(item)) {
      result.push(pyStrip(item));
    } else if (isPlainObject(item) && typeof item.id === "string" && pyStrip(item.id)) {
      result.push(pyStrip(item.id));
    } else {
      throw new DreamerError(
        `Curate response ${describeValue(fieldName)} entries must be non-empty ID strings, got ${describeValue(item)}`,
      );
    }
  }
  return [...new Set(result)];
}

export async function curateContext(store: MemStore, dreamer: Dreamer): Promise<CurateResult> {
  if (
    typeof dreamer !== "object" ||
    dreamer === null ||
    typeof (dreamer as Dreamer).completeJson !== "function"
  ) {
    throw new Error("dreamer must provide a callable completeJson(stage, payload)");
  }

  const notes = new NoteStore(store);
  const wiki = new WikiStore(store);
  const context = new ContextManager(store);
  const transcripts = new TranscriptStore(store);
  const config = store.readConfig();

  const allNotes = new Map<string, MemoryNote>();
  for (const note of notes.list()) {
    allNotes.set(note.id, note);
  }
  const activeNotes = new Map<string, MemoryNote>();
  for (const [noteId, note] of allNotes) {
    if (ACTIVE_STATUSES.has(note.status)) {
      activeNotes.set(noteId, note);
    }
  }
  const existingPages = new Map<string, WikiPage>();
  for (const page of wiki.list()) {
    existingPages.set(page.slug, page);
  }

  const compact = !(dreamer instanceof ScriptedDreamer);
  const rawCandidates: CurateCandidate[] = [
    ...[...activeNotes.values()].map(noteToCandidate),
    ...[...existingPages.values()].map(pageToCandidate),
  ];
  const notesPayload = new Map<string, CurateCandidate>();
  if (compact) {
    for (const page of existingPages.values()) {
      for (const noteId of page.source_notes) {
        const note = allNotes.get(noteId);
        if (note !== undefined && !notesPayload.has(noteId)) {
          notesPayload.set(noteId, noteToCandidate(note));
        }
      }
    }
  } else {
    for (const [noteId, note] of allNotes) {
      notesPayload.set(noteId, noteToCandidate(note));
    }
  }
  const reference = referenceTimeUs(rawCandidates.map((item) => item.updated_at));
  for (const item of rawCandidates) {
    item.score = scoreCandidateWithReferenceUs(item, reference, notesPayload);
  }
  rawCandidates.sort((a, b) => compareScored(a, b));

  let candidatesPayload = rawCandidates;
  let wikiPagesPayload = [...existingPages.values()].map(pageToPayload);
  if (compact) {
    const wikiScores = new Map<string, number>();
    for (const item of rawCandidates) {
      if (item.kind === "wiki" && typeof item.slug === "string" && typeof item.score === "number") {
        wikiScores.set(item.slug, item.score);
      }
    }
    candidatesPayload = rawCandidates
      .slice(0, EXTERNAL_MAX_CANDIDATES)
      .map((candidate) =>
        candidate.kind === "wiki"
          ? { ...candidate, body: truncateCodePoints(candidate.body, EXTERNAL_WIKI_BODY_MAX_CHARS) }
          : candidate,
      );
    wikiPagesPayload = [...existingPages.values()]
      .sort((a, b) => {
        const diff = (wikiScores.get(b.slug) ?? 0) - (wikiScores.get(a.slug) ?? 0);
        return diff !== 0 ? diff : compareCodePoints(a.slug, b.slug);
      })
      .slice(0, EXTERNAL_MAX_WIKI_PAGES)
      .map((page) => ({
        ...pageToPayload(page),
        body: truncateCodePoints(page.body, EXTERNAL_WIKI_BODY_MAX_CHARS),
      }));
  }

  const currentMemory = context.load(false);
  const fullPayload: CuratePayload = {
    instructions: CURATE_INSTRUCTIONS,
    current_memory_md: currentMemory,
    budget: {
      max_context_lines: config.max_context_lines,
      max_context_bytes: config.max_context_bytes,
    },
    candidates: candidatesPayload,
    all_notes: [...notesPayload.values()],
    wiki_pages: wikiPagesPayload,
  };
  const { all_notes: _allNotes, ...compactPayload } = fullPayload;
  const payload: Record<string, unknown> = compact ? compactPayload : fullPayload;
  const response: unknown = await dreamer.completeJson("curate", payload);
  if (!isPlainObject(response)) {
    throw new DreamerError(`Curate response must be a JSON object, got ${typeName(response)}`);
  }

  const memoryMd: unknown = response.memory_md;
  if (typeof memoryMd !== "string") {
    throw new DreamerError(
      `Curate response 'memory_md' must be a string, got ${typeName(memoryMd)}`,
    );
  }

  context.validate(memoryMd);

  const validationErrors: ConsolidateError[] = [];
  const validatedPages = validatePages(response.wiki_pages === undefined ? [] : response.wiki_pages, {
    notes,
    transcripts,
    existingPages,
    errors: validationErrors,
  });
  if (validationErrors.length > 0) {
    throw new DreamerError(
      `Curate proposed invalid wiki pages: ${validationErrors.map((error) => error.message).join("; ")}`,
    );
  }

  const postPages = new Map<string, WikiPage | ValidatedPage>(existingPages);
  for (const page of validatedPages) {
    postPages.set(page.slug, page);
  }
  const validSlugs = new Set([...postPages.keys(), INDEX_SLUG]);
  validateProposedLinks(validatedPages, {
    validTargets: validSlugs,
    repairs: new Map(),
    errors: validationErrors,
  });
  if (validationErrors.length > 0) {
    throw new DreamerError(
      `Curate proposed invalid wiki pages: ${validationErrors.map((error) => error.message).join("; ")}`,
    );
  }
  const dangling = [...new Set(extractLinks(memoryMd).filter((target) => !validSlugs.has(target)))].sort(
    compareCodePoints,
  );
  if (dangling.length > 0) {
    throw new DreamerError(`Curated MEMORY.md contains dangling wiki links: ${dangling.join(", ")}`);
  }

  const promoted = stringIdList(response.promoted === undefined ? [] : response.promoted, "promoted");
  const demoted = stringIdList(response.demoted === undefined ? [] : response.demoted, "demoted");

  const demotedNotes: MemoryNote[] = [];
  for (const noteId of demoted) {
    const note = allNotes.get(noteId);
    if (note === undefined) {
      throw new DreamerError(`Demoted note not found: ${describeValue(noteId)}`);
    }
    const citing = [...postPages.values()].filter((page) => page.source_notes.includes(noteId));
    if (citing.length === 0 || !citing.some((page) => noteRepresented(note, page))) {
      throw new DreamerError(
        `Demoted note ${describeValue(noteId)} is not represented in a cited wiki page`,
      );
    }
    if (ACTIVE_STATUSES.has(note.status)) {
      demotedNotes.push(note);
    }
  }

  for (const page of validatedPages) {
    wiki.upsert({
      slug: page.slug,
      title: page.title,
      body: page.body,
      sourceNotes: page.source_notes,
      sourceEvents: page.source_events,
      rebuildIndex: false,
    });
  }
  if (validatedPages.length > 0) {
    wiki.rebuildIndex();
  }

  const remainingBroken = context.brokenLinks(memoryMd);
  if (remainingBroken.length > 0) {
    throw new DreamerError(
      `Curated MEMORY.md contains broken wiki links: ${remainingBroken.join(", ")}`,
    );
  }

  context.write(memoryMd);

  for (const note of demotedNotes) {
    notes.update(note.id, { status: "stale" });
  }

  return new CurateResult({
    candidates: rawCandidates.length,
    promoted,
    demoted,
    wiki_upserted: validatedPages.map((page) => page.slug),
    memory_md: memoryMd,
    usage: context.measure(memoryMd),
  });
}

ScriptedDreamer.registerDefaultHandler("curate", deterministicCurate);
