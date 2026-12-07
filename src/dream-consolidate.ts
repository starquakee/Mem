import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  statSync,
  type Stats,
} from "node:fs";

import { ContextManager, extractLinks } from "./context.js";
import { ACTIVE_STATUSES } from "./dream-audit.js";
import { pyStrip } from "./frontmatter.js";
import { ScriptedDreamer, type Dreamer } from "./llm/index.js";
import { describeValue, isPlainObject, typeName } from "./llm/base.js";
import { isValidSlug, validateSlug, type MemoryNote, type WikiPage } from "./models.js";
import { NoteError, NoteStore } from "./notes.js";
import { MemStore } from "./store.js";
import { TranscriptError, TranscriptStore } from "./transcripts.js";
import { INDEX_SLUG, WikiError, WikiStore } from "./wiki.js";

export { ACTIVE_STATUSES, INDEX_SLUG };

export const GENERAL_SLUG = "general";

export const CONSOLIDATE_INSTRUCTIONS =
  "Consolidate active notes into linked wiki topic pages. Return " +
  '{"pages": [{"slug", "title", "body", "source_notes", "source_events"}], ' +
  '"archive_notes": ["note-..."], "link_repairs": [{"from": "old-slug", "to": "new-slug"}]}. ' +
  "Use lowercase hyphenated slugs (^[a-z0-9][a-z0-9-]*$, never 'index'), connect related " +
  "pages with [[slug]] or [[slug|Label]], and preserve note IDs and <session_id>:<event_id> " +
  "citations in page bodies and source_notes/source_events. Only list a note in archive_notes " +
  "after a cited wiki page represents its content. Return empty lists when nothing changes.";

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const NON_SLUG_RE = /[^a-z0-9]+/g;
const LEADING_TRAILING_HYPHEN_RE = /^-+|-+$/g;
const RELATED_LINE_RE = /^Related:\s*(?:\[\[[a-z0-9-]+(?:\|[^\[\]]*)?\]\][,\s]*)+$/;
const TERM_RE = /[a-z0-9]+|[\u4e00-\u9fff]/g;
const STOPWORDS: ReadonlySet<string> = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "are",
  "was",
  "were",
  "is",
  "a",
  "an",
  "to",
  "of",
  "in",
  "on",
  "at",
  "by",
  "or",
  "as",
  "it",
  "be",
]);

export interface ConsolidateResultOptions {
  checked: number;
  pages_upserted: number;
  notes_archived: number;
  links_repaired: number;
  slugs?: string[];
  archived?: string[];
  items?: Record<string, unknown>[];
}

export interface ConsolidateResultDict {
  checked: number;
  pages_upserted: number;
  notes_archived: number;
  links_repaired: number;
  slugs: string[];
  archived: string[];
  items: Record<string, unknown>[];
}

export interface ConsolidateError {
  index: number;
  field: string | null;
  code: string;
  message: string;
  [key: string]: unknown;
}

export interface ConsolidateValidationErrorDict {
  error: "consolidate_validation_failed";
  count: number;
  errors: ConsolidateError[];
}

export interface ValidatedPage {
  slug: string;
  title: string;
  body: string;
  source_notes: string[];
  source_events: string[];
}

export interface PageValidationContext {
  notes: NoteStore;
  transcripts: TranscriptStore;
  existingPages: ReadonlyMap<string, WikiPage>;
  errors: ConsolidateError[];
}

export interface ProposedLinkContext {
  validTargets: ReadonlySet<string>;
  repairs: ReadonlyMap<string, string>;
  errors: ConsolidateError[];
}

export interface ConsolidatePayloadNote extends Record<string, unknown> {
  id: string;
  session_id: string;
  body: string;
  status: string;
  tags: string[];
  use_count: number;
  created_at: string;
  updated_at: string;
  source_events: string[];
  resolved_events: Record<string, unknown>[];
}

export interface ConsolidatePayload extends Record<string, unknown> {
  instructions: string;
  notes: ConsolidatePayloadNote[];
  wiki_pages: Record<string, unknown>[];
  dangling_links: { source: string; target: string }[];
}

export class ConsolidateResult {
  readonly checked: number;
  readonly pages_upserted: number;
  readonly notes_archived: number;
  readonly links_repaired: number;
  readonly slugs: string[];
  readonly archived: string[];
  readonly items: Record<string, unknown>[];

  constructor(options: ConsolidateResultOptions) {
    if (!isPlainObject(options)) {
      throw new Error(`ConsolidateResult options must be a mapping, got ${typeName(options)}`);
    }
    for (const name of ["checked", "pages_upserted", "notes_archived", "links_repaired"] as const) {
      const value: unknown = options[name];
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
        throw new Error(`${name} must be a non-negative int, got ${describeValue(value)}`);
      }
    }
    if (options.notes_archived > options.checked) {
      throw new Error(
        `notes_archived (${options.notes_archived}) cannot exceed checked (${options.checked})`,
      );
    }
    const slugs: unknown = options.slugs === undefined ? [] : options.slugs;
    if (!Array.isArray(slugs) || slugs.some((slug) => typeof slug !== "string")) {
      throw new Error("slugs must be a list of strings");
    }
    const archived: unknown = options.archived === undefined ? [] : options.archived;
    if (!Array.isArray(archived) || archived.some((noteId) => typeof noteId !== "string")) {
      throw new Error("archived must be a list of strings");
    }
    if (slugs.length !== options.pages_upserted) {
      throw new Error("slugs length must equal pages_upserted");
    }
    if (archived.length !== options.notes_archived) {
      throw new Error("archived length must equal notes_archived");
    }
    const items: unknown = options.items === undefined ? [] : options.items;
    if (!Array.isArray(items) || items.some((item) => !isPlainObject(item))) {
      throw new Error("items must be a list of dicts");
    }
    this.checked = options.checked;
    this.pages_upserted = options.pages_upserted;
    this.notes_archived = options.notes_archived;
    this.links_repaired = options.links_repaired;
    this.slugs = [...slugs];
    this.archived = [...archived];
    this.items = items.map((item) => ({ ...item }));
  }

  toDict(): ConsolidateResultDict {
    return {
      checked: this.checked,
      pages_upserted: this.pages_upserted,
      notes_archived: this.notes_archived,
      links_repaired: this.links_repaired,
      slugs: [...this.slugs],
      archived: [...this.archived],
      items: this.items.map((item) => ({ ...item })),
    };
  }
}

export class ConsolidateValidationError extends Error {
  readonly errors: ConsolidateError[];

  constructor(errors: Iterable<ConsolidateError>) {
    if (
      typeof errors === "string" ||
      errors === null ||
      errors === undefined ||
      isPlainObject(errors) ||
      typeof (errors as Iterable<unknown>)[Symbol.iterator] !== "function"
    ) {
      throw new Error("errors must be an iterable of error mappings");
    }
    const collected: ConsolidateError[] = [...errors];
    if (collected.length === 0 || collected.some((error) => !isPlainObject(error))) {
      throw new Error("ConsolidateValidationError requires at least one error mapping");
    }
    const copied = collected.map((error) => ({ ...error }));
    const summary = copied
      .map((error) => `[${error.index}] ${error.code}: ${error.message}`)
      .join("; ");
    super(`Consolidate validation failed (${copied.length} error(s)): ${summary}`);
    this.name = "ConsolidateValidationError";
    this.errors = copied;
  }

  toDict(): ConsolidateValidationErrorDict {
    return {
      error: "consolidate_validation_failed",
      count: this.errors.length,
      errors: this.errors.map((error) => ({ ...error })),
    };
  }
}

function makeError(
  index: number,
  field: string | null,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): ConsolidateError {
  return {
    index,
    field,
    code,
    message,
    ...extra,
  };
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

function statOrNull(target: string): Stats | null {
  try {
    return statSync(target);
  } catch (err) {
    if (isNodeError(err, "ENOENT") || isNodeError(err, "ENOTDIR")) {
      return null;
    }
    throw err;
  }
}

function stringArraysEqual(a: readonly unknown[], b: unknown): boolean {
  if (!Array.isArray(b) || a.length !== b.length) {
    return false;
  }
  return a.every((item, index) => item === b[index]);
}

function dedupe<T>(items: Iterable<T>): T[] {
  return [...new Set(items)];
}

export function tagToSlug(tag: unknown): string {
  if (typeof tag !== "string") {
    return GENERAL_SLUG;
  }
  const slug = pyStrip(tag).toLowerCase().replace(NON_SLUG_RE, "-").replace(LEADING_TRAILING_HYPHEN_RE, "");
  if (!slug || !isValidSlug(slug)) {
    return GENERAL_SLUG;
  }
  if (slug === INDEX_SLUG) {
    return `${INDEX_SLUG}-topic`;
  }
  return slug;
}

export function titleForSlug(slug: string): string {
  const words = slug
    .split("-")
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1));
  return words.length > 0 ? words.join(" ") : "General";
}

export function primarySlug(note: Record<string, unknown>): string {
  const tags = note.tags;
  if (Array.isArray(tags) && tags.length > 0) {
    return tagToSlug(tags[0]);
  }
  return GENERAL_SLUG;
}

export function splitRelatedLines(body: string): [string, string[]] {
  const lines = body.split("\n");
  while (lines.length > 0 && !pyStrip(lines[lines.length - 1])) {
    lines.pop();
  }
  const related: string[] = [];
  while (lines.length > 0 && RELATED_LINE_RE.test(pyStrip(lines[lines.length - 1]))) {
    related.unshift(pyStrip(lines[lines.length - 1]));
    lines.pop();
    while (lines.length > 0 && !pyStrip(lines[lines.length - 1])) {
      lines.pop();
    }
  }
  return [lines.join("\n"), related];
}

function stripRelatedLines(body: string): string {
  return splitRelatedLines(body)[0];
}

function coCitationMap(
  notes: Iterable<Record<string, unknown>>,
  pages: Iterable<unknown>,
): Map<string, Set<string>> {
  const byEvent = new Map<string, Set<string>>();
  const add = (ref: string, slug: string): void => {
    const existing = byEvent.get(ref);
    if (existing === undefined) {
      byEvent.set(ref, new Set([slug]));
    } else {
      existing.add(slug);
    }
  };
  for (const note of notes) {
    const slug = primarySlug(note);
    const sources = note.source_events;
    if (Array.isArray(sources)) {
      for (const ref of sources) {
        if (typeof ref === "string" && ref) {
          add(ref, slug);
        }
      }
    }
  }
  for (const page of pages) {
    if (!isPlainObject(page)) {
      continue;
    }
    const slug = page.slug;
    const sources = page.source_events;
    if (typeof slug !== "string" || !isValidSlug(slug) || !Array.isArray(sources)) {
      continue;
    }
    for (const ref of sources) {
      if (typeof ref === "string" && ref) {
        add(ref, slug);
      }
    }
  }
  return byEvent;
}

function priorStringList(prior: Record<string, unknown> | undefined, key: string): string[] {
  if (prior === undefined) {
    return [];
  }
  const raw = prior[key] === undefined ? [] : prior[key];
  if (!Array.isArray(raw)) {
    return [];
  }
  return dedupe(raw.filter((item): item is string => typeof item === "string" && Boolean(pyStrip(item))));
}

export function deterministicConsolidate(payload: Record<string, unknown>): Record<string, unknown> {
  if (!isPlainObject(payload)) {
    throw new Error(`payload must be a dict, got ${typeName(payload)}`);
  }
  const rawNotes: unknown = payload.notes === undefined ? [] : payload.notes;
  if (!Array.isArray(rawNotes)) {
    throw new Error(`payload 'notes' must be a list, got ${typeName(rawNotes)}`);
  }
  const rawPages: unknown = payload.wiki_pages === undefined ? [] : payload.wiki_pages;
  if (!Array.isArray(rawPages)) {
    throw new Error(`payload 'wiki_pages' must be a list, got ${typeName(rawPages)}`);
  }

  const notes = rawNotes.filter(
    (note): note is Record<string, unknown> =>
      isPlainObject(note) && typeof note.id === "string" && typeof note.body === "string",
  );
  if (notes.length === 0) {
    return { pages: [], archive_notes: [], link_repairs: [] };
  }

  const existing = new Map<string, Record<string, unknown>>();
  for (const page of rawPages) {
    if (isPlainObject(page) && typeof page.slug === "string") {
      const slug = page.slug;
      if (isValidSlug(slug) && slug !== INDEX_SLUG) {
        existing.set(slug, page);
      }
    }
  }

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

  const knownSlugs = new Set([...existing.keys(), ...groups.keys()]);
  const eventSlugs = coCitationMap(notes, rawPages);

  const pagesOut: Record<string, unknown>[] = [];
  const archiveOut: string[] = [];

  for (const slug of [...groups.keys()].sort(compareCodePoints)) {
    const groupNotes = groups.get(slug) ?? [];
    const prior = existing.get(slug);
    const priorTitle = prior?.title;
    const title =
      prior !== undefined && typeof priorTitle === "string" && pyStrip(priorTitle)
        ? priorTitle
        : titleForSlug(slug);
    const priorBodyRaw = prior?.body;
    const baseBody =
      prior !== undefined && typeof priorBodyRaw === "string"
        ? stripRelatedLines(priorBodyRaw)
        : `# ${titleForSlug(slug)}`;
    const mergedNotes = priorStringList(prior, "source_notes");
    let mergedEvents = priorStringList(prior, "source_events");
    const knownNotes = new Set(mergedNotes);

    const related = new Set<string>();
    if (prior !== undefined && typeof priorBodyRaw === "string") {
      const [, priorRelated] = splitRelatedLines(priorBodyRaw);
      for (const line of priorRelated) {
        for (const target of extractLinks(line)) {
          if (target !== slug && knownSlugs.has(target)) {
            related.add(target);
          }
        }
      }
    }

    const additions: string[] = [];
    for (const note of groupNotes) {
      const noteId = note.id as string;
      const noteBody = pyStrip(note.body as string);
      const rawSources = note.source_events;
      const sources =
        Array.isArray(rawSources)
          ? rawSources.filter((ref): ref is string => typeof ref === "string" && Boolean(pyStrip(ref)))
          : [];
      mergedEvents = dedupe([...mergedEvents, ...sources]);

      const tags: unknown = note.tags === undefined ? [] : note.tags;
      if (Array.isArray(tags)) {
        for (const tag of tags) {
          const other = tagToSlug(tag);
          if (other !== slug && knownSlugs.has(other)) {
            related.add(other);
          }
        }
      }
      for (const ref of sources) {
        for (const other of eventSlugs.get(ref) ?? []) {
          if (other !== slug && knownSlugs.has(other)) {
            related.add(other);
          }
        }
      }

      if (!knownNotes.has(noteId)) {
        knownNotes.add(noteId);
        mergedNotes.push(noteId);
        const citations = [noteId, ...sources].join(", ");
        additions.push(`## ${noteId}\n${noteBody}\n\nSources: ${citations}`);
      }
      archiveOut.push(noteId);
    }

    const parts = baseBody ? [baseBody] : [];
    parts.push(...additions);
    if (related.size > 0) {
      const links = [...related].sort(compareCodePoints).map((other) => `[[${other}]]`).join(", ");
      parts.push(`Related: ${links}`);
    }
    const body = parts.join("\n\n");

    const priorBody =
      prior !== undefined ? (typeof priorBodyRaw === "string" ? pyStrip(priorBodyRaw) : "") : null;
    const priorNotes = prior !== undefined ? (prior.source_notes === undefined ? [] : prior.source_notes) : null;
    const priorEvents =
      prior !== undefined ? (prior.source_events === undefined ? [] : prior.source_events) : null;
    if (
      !existing.has(slug) ||
      body !== priorBody ||
      !stringArraysEqual(mergedNotes, priorNotes) ||
      !stringArraysEqual(mergedEvents, priorEvents)
    ) {
      pagesOut.push({
        slug,
        title: pyStrip(title),
        body,
        source_notes: mergedNotes,
        source_events: mergedEvents,
      });
    }
  }

  return { pages: pagesOut, archive_notes: archiveOut, link_repairs: [] };
}

function resolveEvent(transcripts: TranscriptStore, ref: string): Record<string, unknown> {
  try {
    const event = transcripts.getEvent(ref);
    return {
      ref,
      resolved: true,
      timestamp: event.timestamp,
      role: event.role,
      kind: event.kind,
      content: event.content,
    };
  } catch (err) {
    if (err instanceof TranscriptError) {
      return { ref, resolved: false, error: err.message };
    }
    throw err;
  }
}

function noteToPayload(note: MemoryNote, transcripts: TranscriptStore): ConsolidatePayloadNote {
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
    resolved_events: note.source_events.map((ref) => resolveEvent(transcripts, ref)),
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

function validateStrList(
  raw: unknown,
  context: {
    index: number;
    fieldName: string;
    errors: ConsolidateError[];
    slug: string | null;
  },
): string[] {
  const { index, fieldName, errors, slug } = context;
  if (raw === undefined || raw === null) {
    return [];
  }
  if (
    !Array.isArray(raw) ||
    raw.some((item) => typeof item !== "string" || !pyStrip(item))
  ) {
    errors.push(
      makeError(index, fieldName, "invalid_schema", `${fieldName} must be a list of non-empty strings`, {
        slug,
      }),
    );
    return [];
  }
  return dedupe(raw);
}

export function validatePages(
  rawPages: unknown,
  context: PageValidationContext,
): ValidatedPage[] {
  const { notes, transcripts, existingPages, errors } = context;
  if (!Array.isArray(rawPages)) {
    errors.push(
      makeError(-1, "pages", "invalid_schema", `'pages' must be a list, got ${typeName(rawPages)}`),
    );
    return [];
  }

  const validated: ValidatedPage[] = [];
  const seenSlugs = new Set<string>();

  for (let index = 0; index < rawPages.length; index += 1) {
    const entry: unknown = rawPages[index];
    if (!isPlainObject(entry)) {
      errors.push(
        makeError(index, null, "invalid_entry", `Page entry must be an object, got ${typeName(entry)}`),
      );
      continue;
    }

    const rawSlug: unknown = entry.slug;
    const slug = typeof rawSlug === "string" ? rawSlug : null;
    let slugValid = false;
    if (slug === null || !isValidSlug(slug) || slug === INDEX_SLUG) {
      errors.push(
        makeError(index, "slug", "invalid_slug", `Invalid or reserved wiki slug ${describeValue(rawSlug)}`, {
          slug,
        }),
      );
    } else if (seenSlugs.has(slug)) {
      errors.push(
        makeError(index, "slug", "duplicate_slug", `Multiple page entries target slug ${describeValue(slug)}`, {
          slug,
        }),
      );
    } else {
      seenSlugs.add(slug);
      slugValid = true;
    }

    const rawTitle: unknown = entry.title;
    const titleValid =
      typeof rawTitle === "string" &&
      Boolean(pyStrip(rawTitle)) &&
      !rawTitle.includes("\n") &&
      !rawTitle.includes("\r");
    if (!titleValid) {
      errors.push(
        makeError(index, "title", "invalid_title", "title must be a non-empty single-line string", {
          slug,
        }),
      );
    }

    const rawBody: unknown = entry.body;
    const bodyValid = typeof rawBody === "string" && Boolean(pyStrip(rawBody));
    if (!bodyValid) {
      errors.push(
        makeError(index, "body", "invalid_body", "body must be a non-empty string", { slug }),
      );
    }

    const sourceNotes = validateStrList(entry.source_notes === undefined ? [] : entry.source_notes, {
      index,
      fieldName: "source_notes",
      errors,
      slug,
    });
    const sourceEvents = validateStrList(entry.source_events === undefined ? [] : entry.source_events, {
      index,
      fieldName: "source_events",
      errors,
      slug,
    });

    const inheritedNotes = new Set<string>();
    const inheritedEvents = new Set<string>();
    const priorPage = slug !== null ? existingPages.get(slug) : undefined;
    if (priorPage !== undefined) {
      for (const noteId of priorPage.source_notes) {
        inheritedNotes.add(noteId);
      }
      for (const ref of priorPage.source_events) {
        inheritedEvents.add(ref);
      }
    }

    let notesValid = true;
    for (const noteId of sourceNotes) {
      if (inheritedNotes.has(noteId)) {
        continue;
      }
      try {
        const cited = notes.get(noteId);
        for (const ref of cited.source_events) {
          inheritedEvents.add(ref);
        }
      } catch (err) {
        if (err instanceof NoteError) {
          notesValid = false;
          errors.push(
            makeError(
              index,
              "source_notes",
              "unknown_note",
              `Cited note not found: ${describeValue(noteId)} (${err.message})`,
              { slug },
            ),
          );
        } else {
          throw err;
        }
      }
    }

    let eventsValid = true;
    for (const ref of sourceEvents) {
      if (inheritedEvents.has(ref)) {
        continue;
      }
      try {
        transcripts.getEvent(ref);
      } catch (err) {
        if (err instanceof TranscriptError) {
          eventsValid = false;
          errors.push(
            makeError(
              index,
              "source_events",
              "unknown_event",
              `Cited transcript event not found: ${describeValue(ref)} (${err.message})`,
              { slug },
            ),
          );
        } else {
          throw err;
        }
      }
    }

    if (
      slugValid &&
      titleValid &&
      bodyValid &&
      notesValid &&
      eventsValid &&
      typeof rawSlug === "string" &&
      typeof rawTitle === "string" &&
      typeof rawBody === "string"
    ) {
      validated.push({
        slug: rawSlug,
        title: pyStrip(rawTitle),
        body: rawBody.replace(/^\n+|\n+$/g, ""),
        source_notes: sourceNotes,
        source_events: sourceEvents,
      });
    }
  }

  return validated;
}

function contentTerms(text: string): Set<string> {
  const terms = new Set<string>();
  for (const match of text.toLowerCase().matchAll(TERM_RE)) {
    const token = match[0];
    if (STOPWORDS.has(token)) {
      continue;
    }
    if (token.length === 1 && token.charCodeAt(0) < 128) {
      continue;
    }
    terms.add(token);
  }
  return terms;
}

export function noteRepresented(note: MemoryNote, page: Pick<WikiPage, "body">): boolean {
  const body = pyStrip(note.body);
  if (body && page.body.includes(body)) {
    return true;
  }
  const terms = contentTerms(body);
  if (terms.size === 0) {
    return false;
  }
  const pageLower = page.body.toLowerCase();
  let present = 0;
  for (const term of terms) {
    if (pageLower.includes(term)) {
      present += 1;
    }
  }
  return present / terms.size >= 0.6;
}

function validateArchiveNotes(
  rawArchive: unknown,
  context: {
    postPages: ReadonlyMap<string, WikiPage | ValidatedPage>;
    activeNotes: ReadonlyMap<string, MemoryNote>;
    errors: ConsolidateError[];
  },
): string[] {
  const { postPages, activeNotes, errors } = context;
  if (!Array.isArray(rawArchive)) {
    errors.push(
      makeError(
        -1,
        "archive_notes",
        "invalid_schema",
        `'archive_notes' must be a list, got ${typeName(rawArchive)}`,
      ),
    );
    return [];
  }

  const validated: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < rawArchive.length; index += 1) {
    const rawId: unknown = rawArchive[index];
    if (typeof rawId !== "string" || !pyStrip(rawId)) {
      errors.push(
        makeError(
          index,
          "archive_notes",
          "invalid_note_id",
          `archive_notes entries must be non-empty strings, got ${describeValue(rawId)}`,
        ),
      );
      continue;
    }
    if (seen.has(rawId)) {
      errors.push(
        makeError(
          index,
          "archive_notes",
          "duplicate_note",
          `Note ${describeValue(rawId)} listed multiple times in archive_notes`,
          { note_id: rawId },
        ),
      );
      continue;
    }
    seen.add(rawId);

    const note = activeNotes.get(rawId);
    if (note === undefined) {
      errors.push(
        makeError(
          index,
          "archive_notes",
          "inactive_or_unknown_note",
          `Note ${describeValue(rawId)} is not an existing active note`,
          { note_id: rawId },
        ),
      );
      continue;
    }

    const citingPages = [...postPages.values()].filter((page) => page.source_notes.includes(rawId));
    if (citingPages.length === 0) {
      errors.push(
        makeError(
          index,
          "archive_notes",
          "unrepresented_note",
          `Note ${describeValue(rawId)} is not cited in source_notes of any wiki page`,
          { note_id: rawId },
        ),
      );
      continue;
    }
    if (!citingPages.some((page) => noteRepresented(note, page))) {
      errors.push(
        makeError(
          index,
          "archive_notes",
          "unrepresented_content",
          `Content of note ${describeValue(rawId)} is not represented in its citing wiki page`,
          { note_id: rawId },
        ),
      );
      continue;
    }
    validated.push(rawId);
  }

  return validated;
}

function validateLinkRepairs(
  rawRepairs: unknown,
  context: { validTargets: ReadonlySet<string>; errors: ConsolidateError[] },
): Map<string, string> {
  const { validTargets, errors } = context;
  if (rawRepairs === undefined || rawRepairs === null) {
    return new Map();
  }
  let entries: [unknown, unknown][] = [];
  if (isPlainObject(rawRepairs)) {
    entries = Object.entries(rawRepairs);
  } else if (Array.isArray(rawRepairs)) {
    for (const item of rawRepairs) {
      if (!isPlainObject(item)) {
        errors.push(
          makeError(
            -1,
            "link_repairs",
            "invalid_entry",
            `Link repair entry must be an object, got ${typeName(item)}`,
          ),
        );
        continue;
      }
      const oldTarget = Object.hasOwn(item, "from") ? item.from : item.old;
      const newTarget = Object.hasOwn(item, "to") ? item.to : item.new;
      entries.push([oldTarget, newTarget]);
    }
  } else {
    errors.push(
      makeError(
        -1,
        "link_repairs",
        "invalid_schema",
        "'link_repairs' must be an object mapping or a list of {from, to} objects",
      ),
    );
    return new Map();
  }

  const validated = new Map<string, string>();
  for (let index = 0; index < entries.length; index += 1) {
    const [oldTarget, newTarget] = entries[index];
    const oldValid =
      typeof oldTarget === "string" &&
      Boolean(pyStrip(oldTarget)) &&
      !/[\[\]|\r\n]/.test(oldTarget);
    if (!oldValid) {
      errors.push(
        makeError(
          index,
          "link_repairs",
          "invalid_repair_source",
          `Invalid link repair source ${describeValue(oldTarget)}`,
        ),
      );
      continue;
    }
    const cleanOld = pyStrip(oldTarget);
    let cleanNew: string;
    try {
      cleanNew = validateSlug(newTarget);
      if (cleanNew === INDEX_SLUG) {
        throw new WikiError(
          `Reserved wiki slug ${describeValue(INDEX_SLUG)} cannot be a repair target`,
        );
      }
    } catch (err) {
      errors.push(
        makeError(
          index,
          "link_repairs",
          "invalid_repair_target",
          err instanceof Error ? err.message : String(err),
        ),
      );
      continue;
    }
    if (!validTargets.has(cleanNew)) {
      errors.push(
        makeError(
          index,
          "link_repairs",
          "unknown_repair_target",
          `Link repair target ${describeValue(cleanNew)} does not exist in the wiki`,
        ),
      );
      continue;
    }
    validated.set(cleanOld, cleanNew);
  }
  return validated;
}

export function validateProposedLinks(
  pages: Iterable<ValidatedPage>,
  context: ProposedLinkContext,
): void {
  const { validTargets, repairs, errors } = context;
  let index = 0;
  for (const page of pages) {
    for (const target of extractLinks(page.body)) {
      if (validTargets.has(target)) {
        continue;
      }
      const repaired = repairs.get(target);
      if (repaired !== undefined && validTargets.has(repaired)) {
        continue;
      }
      errors.push(
        makeError(
          index,
          "body",
          "dangling_link",
          `Page ${describeValue(page.slug)} links to missing wiki target [[${target}]]`,
          { slug: page.slug, target },
        ),
      );
    }
    index += 1;
  }
}

function prevalidateMemoryRepairs(
  store: MemStore,
  context: {
    existingPages: ReadonlyMap<string, WikiPage>;
    validatedPages: Iterable<ValidatedPage>;
    repairs: ReadonlyMap<string, string>;
  },
): void {
  const { existingPages, validatedPages, repairs } = context;
  if (repairs.size === 0) {
    return;
  }
  const postSlugs = new Set([...existingPages.keys(), ...[...validatedPages].map((p) => p.slug)]);
  const active = new Map<string, string>();
  for (const [oldTarget, newTarget] of repairs) {
    if (oldTarget !== INDEX_SLUG && !postSlugs.has(oldTarget)) {
      active.set(oldTarget, newTarget);
    }
  }
  if (active.size === 0) {
    return;
  }
  const memoryPath = store.memoryPath;
  if (!statOrNull(memoryPath)?.isFile()) {
    return;
  }
  if (lstatOrNull(memoryPath)?.isSymbolicLink()) {
    throw new WikiError(`Refusing to access symlinked MEMORY.md ${memoryPath}`);
  }
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(memoryPath, flags);
  } catch (err) {
    if (isNodeError(err, "ELOOP")) {
      throw new WikiError(`Refusing to access symlinked MEMORY.md ${memoryPath}`);
    }
    throw err;
  }
  let rawMemory: string;
  try {
    if (!fstatSync(fd).isFile()) {
      throw new WikiError(`MEMORY.md at ${memoryPath} is not a regular file`);
    }
    try {
      rawMemory = UTF8_DECODER.decode(readFileSync(fd));
    } catch (err) {
      throw new WikiError(
        `MEMORY.md at ${memoryPath} is not valid UTF-8: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  } finally {
    closeSync(fd);
  }
  const [candidateMemory, count] = WikiStore.rewriteBody(rawMemory, active);
  if (count > 0) {
    new ContextManager(store).validate(candidateMemory);
  }
}

export async function consolidateWiki(store: MemStore, dreamer: Dreamer): Promise<ConsolidateResult> {
  if (
    typeof dreamer !== "object" ||
    dreamer === null ||
    typeof (dreamer as Dreamer).completeJson !== "function"
  ) {
    throw new Error("dreamer must provide a callable completeJson(stage, payload)");
  }

  const notes = new NoteStore(store);
  const wiki = new WikiStore(store);
  const transcripts = new TranscriptStore(store);

  const activeNotes = new Map<string, MemoryNote>();
  for (const note of notes.list()) {
    if (ACTIVE_STATUSES.has(note.status)) {
      activeNotes.set(note.id, note);
    }
  }
  const existingPages = new Map<string, WikiPage>();
  for (const page of wiki.list()) {
    existingPages.set(page.slug, page);
  }
  const danglingLinks = wiki.danglingLinks();

  if (
    !(dreamer instanceof ScriptedDreamer) &&
    activeNotes.size === 0 &&
    danglingLinks.length === 0
  ) {
    return new ConsolidateResult({
      checked: 0,
      pages_upserted: 0,
      notes_archived: 0,
      links_repaired: 0,
    });
  }

  const payload: ConsolidatePayload = {
    instructions: CONSOLIDATE_INSTRUCTIONS,
    notes: [...activeNotes.values()].map((note) => noteToPayload(note, transcripts)),
    wiki_pages: [...existingPages.values()].map(pageToPayload),
    dangling_links: danglingLinks,
  };
  const response: unknown = await dreamer.completeJson("consolidate", payload);
  if (!isPlainObject(response)) {
    throw new ConsolidateValidationError([
      makeError(
        -1,
        null,
        "invalid_response",
        `Consolidate response must be a JSON object, got ${typeName(response)}`,
      ),
    ]);
  }

  const errors: ConsolidateError[] = [];
  const validatedPages = validatePages(response.pages === undefined ? [] : response.pages, {
    notes,
    transcripts,
    existingPages,
    errors,
  });

  const postPages = new Map<string, WikiPage | ValidatedPage>(existingPages);
  for (const page of validatedPages) {
    postPages.set(page.slug, page);
  }

  const archiveIds = validateArchiveNotes(
    response.archive_notes === undefined ? [] : response.archive_notes,
    { postPages, activeNotes, errors },
  );

  const validTargets = new Set([...postPages.keys(), INDEX_SLUG]);
  const repairs = validateLinkRepairs(
    response.link_repairs === undefined ? [] : response.link_repairs,
    { validTargets, errors },
  );
  validateProposedLinks(validatedPages, { validTargets, repairs, errors });

  if (errors.length > 0) {
    throw new ConsolidateValidationError(errors);
  }

  prevalidateMemoryRepairs(store, { existingPages, validatedPages, repairs });

  const items: Record<string, unknown>[] = [];
  for (const page of validatedPages) {
    const upserted = wiki.upsert({
      slug: page.slug,
      title: page.title,
      body: page.body,
      sourceNotes: page.source_notes,
      sourceEvents: page.source_events,
      rebuildIndex: false,
    });
    items.push({
      op: "upsert_page",
      slug: upserted.slug,
      source_notes: [...upserted.source_notes],
      source_events: [...upserted.source_events],
    });
  }
  if (validatedPages.length > 0) {
    wiki.rebuildIndex();
  }

  const linksRepaired = repairs.size > 0 ? wiki.repairLinks(repairs) : 0;
  if (repairs.size > 0) {
    items.push({ op: "repair_links", mapping: Object.fromEntries(repairs), count: linksRepaired });
  }

  for (const noteId of archiveIds) {
    notes.update(noteId, { status: "stale" });
    items.push({ op: "archive_note", note_id: noteId, new_status: "stale" });
  }

  return new ConsolidateResult({
    checked: activeNotes.size,
    pages_upserted: validatedPages.length,
    notes_archived: archiveIds.length,
    links_repaired: linksRepaired,
    slugs: validatedPages.map((page) => page.slug),
    archived: [...archiveIds],
    items,
  });
}

ScriptedDreamer.registerDefaultHandler("consolidate", deterministicConsolidate);
