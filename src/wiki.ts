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

import { ContextManager, WIKI_LINK_RE, extractLinks } from "./context.js";
import {
  FrontmatterError,
  parseFrontmatter,
  pyStrip,
  serializeFrontmatter,
  type FrontmatterMetadata,
} from "./frontmatter.js";
import { nowIso, validateSlug, validateWikiPage, type WikiPage } from "./models.js";
import { NoteStore } from "./notes.js";
import { atomicWriteText, MemStore } from "./store.js";
import { TranscriptStore } from "./transcripts.js";

export const INDEX_SLUG = "index";
export const INDEX_FILENAME = `${INDEX_SLUG}.md`;
export const WIKI_SUFFIX = ".md";
export const BORGES_MIN_SOURCE_CHARS = 1000;

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const REQUIRED_PAGE_FIELDS = ["slug", "title", "updated_at"] as const;
const OPTIONAL_PAGE_FIELDS = ["source_notes", "source_events"] as const;
const ALLOWED_PAGE_FIELDS: ReadonlySet<string> = new Set([
  ...REQUIRED_PAGE_FIELDS,
  ...OPTIONAL_PAGE_FIELDS,
]);

export class WikiError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WikiError";
  }
}

export class WikiNotFoundError extends WikiError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WikiNotFoundError";
  }
}

export interface UpsertWikiPageOptions {
  slug: string;
  title: string;
  body: string;
  sourceNotes?: Iterable<string>;
  sourceEvents?: Iterable<string>;
  rebuildIndex?: boolean;
}

export interface BloatCheck {
  wiki_chars: number;
  source_chars: number;
  ratio: number;
  borges_warning: boolean;
}

export interface WikiGraphNode {
  slug: string;
  title: string;
}

export interface WikiLink {
  source: string;
  target: string;
}

export interface WikiGraph {
  nodes: WikiGraphNode[];
  edges: WikiLink[];
}

export type LinkRepairMapping = Readonly<Record<string, string>> | ReadonlyMap<string, string>;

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

function compareLinks(a: WikiLink, b: WikiLink): number {
  const bySource = compareCodePoints(a.source, b.source);
  return bySource !== 0 ? bySource : compareCodePoints(a.target, b.target);
}

function decodeUtf8(buffer: Buffer, filePath: string): string {
  try {
    return UTF8_DECODER.decode(buffer);
  } catch (err) {
    throw new WikiError(
      `Wiki page ${filePath} is not valid UTF-8: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

function validateTopicSlug(slug: unknown): string {
  let clean: string;
  try {
    clean = validateSlug(slug);
  } catch (err) {
    throw new WikiError(err instanceof Error ? err.message : String(err), { cause: err });
  }
  if (clean === INDEX_SLUG) {
    throw new WikiError(
      `Reserved wiki slug ${JSON.stringify(INDEX_SLUG)} cannot be used for a topic page`,
    );
  }
  return clean;
}

function coerceStrList(name: string, value: unknown): string[] {
  if (
    typeof value === "string" ||
    typeof value !== "object" ||
    value === null ||
    value instanceof Map ||
    ArrayBuffer.isView(value) ||
    typeof (value as Iterable<unknown>)[Symbol.iterator] !== "function"
  ) {
    throw new WikiError(`${name} must be an iterable of strings, got ${typeName(value)}`);
  }
  const items: string[] = [];
  for (const item of value as Iterable<unknown>) {
    if (typeof item !== "string" || !pyStrip(item)) {
      throw new WikiError(`${name} items must be non-empty strings, got ${describeValue(item)}`);
    }
    items.push(item);
  }
  return items;
}

function requireStrField(name: string, value: unknown): string {
  if (typeof value !== "string" || !pyStrip(value)) {
    throw new WikiError(`Frontmatter field ${describeValue(name)} must be a non-empty string`);
  }
  return value;
}

function requireStrListField(name: string, value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new WikiError(`Frontmatter field ${describeValue(name)} must be a list of strings`);
  }
  return coerceStrList(name, value);
}

function validateTitle(title: unknown): string {
  if (typeof title !== "string") {
    throw new WikiError(`title must be a str, got ${typeName(title)}`);
  }
  if (title.includes("\n") || title.includes("\r")) {
    throw new WikiError("title must be a single-line string without CR/LF characters");
  }
  if (LONE_SURROGATE_RE.test(title)) {
    throw new WikiError("title must be valid UTF-8 without lone surrogates");
  }
  const clean = pyStrip(title);
  if (!clean) {
    throw new WikiError("title must be a non-empty string");
  }
  return clean;
}

function validateMapping(mapping: unknown): Map<string, string> {
  let entries: Iterable<[unknown, unknown]>;
  if (mapping instanceof Map) {
    entries = mapping.entries();
  } else if (isPlainObject(mapping)) {
    entries = Object.entries(mapping);
  } else {
    throw new WikiError(`mapping must be a mapping of str to str, got ${typeName(mapping)}`);
  }
  const validated = new Map<string, string>();
  for (const [oldTarget, newTarget] of entries) {
    if (
      typeof oldTarget !== "string" ||
      !pyStrip(oldTarget) ||
      /[\[\]|\r\n]/.test(oldTarget)
    ) {
      throw new WikiError(`Invalid link repair source target ${describeValue(oldTarget)}`);
    }
    validated.set(pyStrip(oldTarget), validateTopicSlug(newTarget));
  }
  return validated;
}

export function summarizeBody(body: string): string {
  if (typeof body !== "string") {
    throw new WikiError(`body must be a str, got ${typeName(body)}`);
  }
  for (const rawLine of body.split("\n")) {
    const line = pyStrip(rawLine);
    if (!line || line.startsWith("#")) {
      continue;
    }
    return line;
  }
  return "";
}

export function rewriteWikiLinks(text: string, mapping: LinkRepairMapping): [string, number] {
  if (typeof text !== "string") {
    throw new WikiError(`text must be a str, got ${typeName(text)}`);
  }
  let lookup: ReadonlyMap<string, string>;
  if (mapping instanceof Map) {
    lookup = mapping;
  } else if (isPlainObject(mapping)) {
    lookup = new Map(Object.entries(mapping));
  } else {
    throw new WikiError(`mapping must be a mapping of str to str, got ${typeName(mapping)}`);
  }
  let count = 0;
  const rewritten = text.replace(WIKI_LINK_RE, (match, rawTarget: string) => {
    const replacement = lookup.get(pyStrip(rawTarget));
    if (replacement === undefined) {
      return match;
    }
    count += 1;
    const labelPart = match.slice(2 + rawTarget.length, -2);
    return `[[${replacement}${labelPart}]]`;
  });
  return [rewritten, count];
}

export class WikiStore {
  readonly store: MemStore;

  constructor(store: MemStore) {
    if (!(store instanceof MemStore)) {
      throw new WikiError("store must be a MemStore instance");
    }
    this.store = store;
  }

  pagePath(slug: string): string {
    return path.join(this.store.wikiDir, `${validateTopicSlug(slug)}${WIKI_SUFFIX}`);
  }

  upsert(options: UpsertWikiPageOptions): WikiPage {
    if (!isPlainObject(options)) {
      throw new WikiError(`options must be a mapping, got ${typeName(options)}`);
    }
    const cleanSlug = validateTopicSlug(options.slug);
    const cleanTitle = validateTitle(options.title);
    if (typeof options.body !== "string") {
      throw new WikiError(`body must be a str, got ${typeName(options.body)}`);
    }
    if (LONE_SURROGATE_RE.test(options.body)) {
      throw new WikiError("body must be valid UTF-8 without lone surrogates");
    }
    const cleanBody = options.body.replace(/^\n+|\n+$/g, "");
    const cleanNotes =
      options.sourceNotes === undefined ? [] : coerceStrList("source_notes", options.sourceNotes);
    const cleanEvents =
      options.sourceEvents === undefined ? [] : coerceStrList("source_events", options.sourceEvents);
    if (options.rebuildIndex !== undefined && typeof options.rebuildIndex !== "boolean") {
      throw new WikiError(`rebuildIndex must be a bool, got ${typeName(options.rebuildIndex)}`);
    }

    const page: WikiPage = {
      slug: cleanSlug,
      title: cleanTitle,
      body: cleanBody,
      source_notes: cleanNotes,
      source_events: cleanEvents,
      updated_at: nowIso(),
    };
    const filePath = this.pagePath(cleanSlug);
    if (lstatOrNull(filePath)?.isSymbolicLink()) {
      throw new WikiError(`Refusing to overwrite symlinked wiki page ${filePath}`);
    }
    let rendered: string;
    try {
      rendered = WikiStore.render(page);
    } catch (err) {
      if (err instanceof WikiError) {
        throw err;
      }
      throw new WikiError(
        `Invalid wiki page ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    atomicWriteText(filePath, rendered);
    if (options.rebuildIndex !== false) {
      this.rebuildIndex();
    }
    return page;
  }

  get(slug: string): WikiPage {
    return this.readPage(this.pagePath(slug));
  }

  list(): WikiPage[] {
    const directory = this.store.wikiDir;
    const dirStat = statOrNull(directory);
    if (!dirStat?.isDirectory()) {
      return [];
    }
    const pages: WikiPage[] = [];
    for (const name of readdirSync(directory)) {
      if (!name.endsWith(WIKI_SUFFIX) || name.startsWith(".") || name === INDEX_FILENAME) {
        continue;
      }
      const filePath = path.join(directory, name);
      const entryStat = lstatOrNull(filePath);
      if (entryStat === null || entryStat.isSymbolicLink() || !entryStat.isFile()) {
        continue;
      }
      validateTopicSlug(name.slice(0, -WIKI_SUFFIX.length));
      pages.push(this.readPage(filePath));
    }
    pages.sort((a, b) => compareCodePoints(a.slug, b.slug));
    return pages;
  }

  delete(slug: string): void {
    const filePath = this.pagePath(slug);
    const stat = lstatOrNull(filePath);
    if (stat?.isSymbolicLink()) {
      throw new WikiError(`Refusing to delete symlinked wiki page ${filePath}`);
    }
    if (!stat?.isFile()) {
      throw new WikiNotFoundError(`Wiki page not found: ${describeValue(slug)}`);
    }
    unlinkSync(filePath);
    this.rebuildIndex();
  }

  rebuildIndex(): string {
    const pages = this.list();
    const lines = ["# Wiki Index", ""];
    if (pages.length === 0) {
      lines.push("_No wiki pages yet._");
    }
    for (const page of pages) {
      const summary = summarizeBody(page.body);
      const count = extractLinks(page.body).length;
      let entry = `- [[${page.slug}|${page.title}]]`;
      if (summary) {
        entry = `${entry} — ${summary}`;
      }
      lines.push(`${entry} (outbound links: ${count})`);
    }
    const text = `${lines.join("\n")}\n`;
    atomicWriteText(path.join(this.store.wikiDir, INDEX_FILENAME), text);
    return text;
  }

  graph(): WikiGraph {
    const pages = this.list();
    const existing = new Set(pages.map((page) => page.slug));
    const nodes: WikiGraphNode[] = pages.map((page) => ({ slug: page.slug, title: page.title }));
    const edgePairs = new Map<string, WikiLink>();
    for (const page of pages) {
      for (const target of extractLinks(page.body)) {
        if (existing.has(target)) {
          edgePairs.set(JSON.stringify([page.slug, target]), { source: page.slug, target });
        }
      }
    }
    const edges = Array.from(edgePairs.values()).sort(compareLinks);
    return { nodes, edges };
  }

  danglingLinks(): WikiLink[] {
    const pages = this.list();
    const existing = new Set(pages.map((page) => page.slug));
    const dangling = new Map<string, WikiLink>();
    for (const page of pages) {
      for (const target of extractLinks(page.body)) {
        if (target === INDEX_SLUG || existing.has(target)) {
          continue;
        }
        dangling.set(JSON.stringify([page.slug, target]), { source: page.slug, target });
      }
    }
    return Array.from(dangling.values()).sort(compareLinks);
  }

  repairLinks(mapping: LinkRepairMapping): number {
    const replacements = validateMapping(mapping);
    const pages = this.list();
    const existing = new Set(pages.map((page) => page.slug));
    const active = new Map<string, string>();
    for (const [oldTarget, newTarget] of replacements) {
      if (oldTarget !== INDEX_SLUG && !existing.has(oldTarget)) {
        active.set(oldTarget, newTarget);
      }
    }

    const updatedPages: WikiPage[] = [];
    let total = 0;
    if (active.size > 0) {
      for (const page of pages) {
        const [newBody, count] = rewriteWikiLinks(page.body, active);
        if (count > 0) {
          total += count;
          updatedPages.push({
            slug: page.slug,
            title: page.title,
            body: newBody,
            source_notes: [...page.source_notes],
            source_events: [...page.source_events],
            updated_at: nowIso(),
          });
        }
      }
    }

    const memoryPath = this.store.memoryPath;
    let newMemory: string | null = null;
    if (active.size > 0 && statOrNull(memoryPath)?.isFile()) {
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
      const [candidateMemory, memoryCount] = rewriteWikiLinks(rawMemory, active);
      if (memoryCount > 0) {
        total += memoryCount;
        new ContextManager(this.store).validate(candidateMemory);
        newMemory = candidateMemory;
      }
    }

    for (const page of updatedPages) {
      const filePath = this.pagePath(page.slug);
      if (lstatOrNull(filePath)?.isSymbolicLink()) {
        throw new WikiError(`Refusing to overwrite symlinked wiki page ${filePath}`);
      }
      atomicWriteText(filePath, WikiStore.render(page));
    }
    if (newMemory !== null) {
      atomicWriteText(memoryPath, newMemory);
    }
    this.rebuildIndex();
    return total;
  }

  bloatCheck(): BloatCheck {
    let wikiChars = 0;
    for (const page of this.list()) {
      wikiChars += Array.from(page.body).length;
    }
    let notesChars = 0;
    for (const note of new NoteStore(this.store).list()) {
      notesChars += Array.from(note.body).length;
    }
    const transcripts = new TranscriptStore(this.store);
    let transcriptChars = 0;
    for (const sessionId of transcripts.listSessions()) {
      for (const event of transcripts.readSession(sessionId)) {
        transcriptChars += Array.from(event.content).length;
      }
    }
    const sourceChars = notesChars + transcriptChars;
    const ratio = sourceChars > 0 ? wikiChars / sourceChars : 0;
    const threshold = this.store.readConfig().borges_ratio_warn;
    return {
      wiki_chars: wikiChars,
      source_chars: sourceChars,
      ratio,
      borges_warning: sourceChars >= BORGES_MIN_SOURCE_CHARS && ratio > threshold,
    };
  }

  static rewriteBody(text: string, mapping: LinkRepairMapping): [string, number] {
    return rewriteWikiLinks(text, mapping);
  }

  private static render(page: WikiPage): string {
    return serializeFrontmatter(
      {
        slug: page.slug,
        title: page.title,
        updated_at: page.updated_at,
        source_notes: [...page.source_notes],
        source_events: [...page.source_events],
      },
      page.body,
    );
  }

  private readPage(filePath: string): WikiPage {
    const stem = path.basename(filePath).slice(0, -WIKI_SUFFIX.length);
    const stat = lstatOrNull(filePath);
    if (stat?.isSymbolicLink()) {
      throw new WikiError(`Refusing to access symlinked wiki page ${filePath}`);
    }
    if (!stat?.isFile()) {
      throw new WikiNotFoundError(`Wiki page not found: ${describeValue(stem)}`);
    }

    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
    let fd: number;
    try {
      fd = openSync(filePath, flags);
    } catch (err) {
      if (isNodeError(err, "ENOENT")) {
        throw new WikiNotFoundError(`Wiki page not found: ${describeValue(stem)}`);
      }
      if (isNodeError(err, "ELOOP")) {
        throw new WikiError(`Refusing to access symlinked wiki page ${filePath}`);
      }
      throw err;
    }
    let raw: string;
    try {
      if (!fstatSync(fd).isFile()) {
        throw new WikiNotFoundError(`Wiki page not found: ${describeValue(stem)}`);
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
        throw new WikiError(`Invalid frontmatter in wiki page ${filePath}: ${err.message}`, {
          cause: err,
        });
      }
      throw err;
    }

    const missing = REQUIRED_PAGE_FIELDS.filter((key) => !Object.hasOwn(metadata, key)).sort(
      compareCodePoints,
    );
    if (missing.length > 0) {
      throw new WikiError(
        `Wiki page ${filePath} missing required frontmatter fields: ${missing.join(", ")}`,
      );
    }
    const unknown = Object.keys(metadata)
      .filter((key) => !ALLOWED_PAGE_FIELDS.has(key))
      .sort(compareCodePoints);
    if (unknown.length > 0) {
      throw new WikiError(
        `Wiki page ${filePath} has unknown frontmatter fields: ${unknown.join(", ")}`,
      );
    }

    const slug = validateTopicSlug(metadata.slug);
    if (slug !== stem) {
      throw new WikiError(
        `Wiki slug mismatch in ${filePath}: frontmatter slug ${describeValue(slug)} != filename ${describeValue(stem)}`,
      );
    }

    try {
      const title = requireStrField("title", metadata.title);
      if (title.includes("\n") || title.includes("\r")) {
        throw new WikiError(`Frontmatter field 'title' must be single-line in ${filePath}`);
      }
      return validateWikiPage({
        slug,
        title,
        body,
        source_notes: Object.hasOwn(metadata, "source_notes")
          ? requireStrListField("source_notes", metadata.source_notes)
          : [],
        source_events: Object.hasOwn(metadata, "source_events")
          ? requireStrListField("source_events", metadata.source_events)
          : [],
        updated_at: requireStrField("updated_at", metadata.updated_at),
      });
    } catch (err) {
      if (err instanceof WikiError) {
        throw err;
      }
      throw new WikiError(
        `Invalid wiki page ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  }
}
