import { extractLinks } from "./context.js";
import { pyStrip } from "./frontmatter.js";
import { estimateTokens, type SearchLayer, type SearchResult } from "./models.js";
import { NoteStore } from "./notes.js";
import { MemStore } from "./store.js";
import { TranscriptStore } from "./transcripts.js";
import { WikiStore } from "./wiki.js";

export const DEFAULT_K1 = 1.5;
export const DEFAULT_B = 0.75;
export const WIKI_EXPANSION_DECAY = 0.5;
export const ELLIPSIS = "…";

const SEARCH_TOKEN_RE = /[a-z0-9_]+|[\u4e00-\u9fff]/gi;
const PY_WHITESPACE_CLASS =
  "\\u0009-\\u000d\\u001c-\\u001f\\u0020\\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const PY_WHITESPACE_RUN_RE = new RegExp(`[${PY_WHITESPACE_CLASS}]+`, "g");
const PY_WHITESPACE_CHAR_RE = new RegExp(`[${PY_WHITESPACE_CLASS}]`);
const WORD_CHAR_RE = /[A-Za-z0-9_]/;
const CJK_RE = /[\u4e00-\u9fff]/;

export class SearchError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SearchError";
  }
}

export interface SearchEngineOptions {
  k1?: number;
  b?: number;
}

export interface QueryOptions {
  limit?: number;
  includeTranscripts?: boolean;
  includeStale?: boolean;
  expandWiki?: boolean;
  maxTokens?: number;
}

interface SearchDocument {
  docId: string;
  layer: SearchLayer;
  title: string;
  cleanBody: string;
  chars: string[];
  sourceEvents: string[];
  links: string[];
  termFreqs: Map<string, number>;
  length: number;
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

function isCjk(char: string): boolean {
  return CJK_RE.test(char);
}

function isWordChar(char: string): boolean {
  return WORD_CHAR_RE.test(char);
}

function isCostToken(char: string): boolean {
  return !PY_WHITESPACE_CHAR_RE.test(char);
}

function collapseWhitespace(body: string): string {
  return body.replace(PY_WHITESPACE_RUN_RE, " ").replace(/^ | $/g, "");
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

export function tokenize(text: string): string[] {
  if (typeof text !== "string") {
    throw new SearchError(`text must be a string, got ${typeName(text)}`);
  }
  const tokens: string[] = [];
  for (const match of text.matchAll(SEARCH_TOKEN_RE)) {
    tokens.push(match[0].toLowerCase());
  }
  return tokens;
}

function makeDocument(
  docId: string,
  layer: SearchLayer,
  title: string,
  indexText: string,
  body: string,
  sourceEvents: readonly string[],
  links: readonly string[] = [],
): SearchDocument {
  const tokens = tokenize(indexText);
  const termFreqs = new Map<string, number>();
  for (const token of tokens) {
    termFreqs.set(token, (termFreqs.get(token) ?? 0) + 1);
  }
  const cleanBody = collapseWhitespace(body);
  return {
    docId,
    layer,
    title,
    cleanBody,
    chars: Array.from(cleanBody),
    sourceEvents: [...sourceEvents],
    links: [...links],
    termFreqs,
    length: tokens.length,
  };
}

function loadDocuments(
  store: MemStore,
  includeTranscripts: boolean,
  includeStale: boolean,
): SearchDocument[] {
  const documents: SearchDocument[] = [];
  for (const note of new NoteStore(store).list()) {
    if (!includeStale && note.status === "stale") {
      continue;
    }
    documents.push(
      makeDocument(`note:${note.id}`, "note", note.id, note.body, note.body, note.source_events),
    );
  }
  for (const page of new WikiStore(store).list()) {
    documents.push(
      makeDocument(
        `wiki:${page.slug}`,
        "wiki",
        page.title,
        `${page.title}\n${page.body}`,
        page.body,
        page.source_events,
        extractLinks(page.body),
      ),
    );
  }
  if (includeTranscripts) {
    const transcripts = new TranscriptStore(store);
    for (const sessionId of transcripts.listSessions()) {
      for (const event of transcripts.readSession(sessionId)) {
        const ref = `${event.session_id}:${event.id}`;
        documents.push(
          makeDocument(`transcript:${ref}`, "transcript", ref, event.content, event.content, [ref]),
        );
      }
    }
  }
  return documents;
}

function chooseWindowStart(
  chars: readonly string[],
  queryTerms: ReadonlySet<string>,
  budget: number,
): number {
  if (queryTerms.size === 0) {
    return 0;
  }
  let matchStart: number | null = null;
  for (let idx = 0; idx < chars.length; idx += 1) {
    const ch = chars[idx];
    if (isWordChar(ch)) {
      let end = idx + 1;
      while (end < chars.length && isWordChar(chars[end])) {
        end += 1;
      }
      let word = "";
      for (let k = idx; k < end; k += 1) {
        word += chars[k];
      }
      if (queryTerms.has(word.toLowerCase())) {
        matchStart = idx;
        break;
      }
      idx = end - 1;
    } else if (isCjk(ch) && queryTerms.has(ch)) {
      matchStart = idx;
      break;
    }
  }
  if (matchStart === null || matchStart === 0) {
    return 0;
  }

  const prefixBudget = Math.floor((budget - 2) / 3);
  if (prefixBudget <= 0) {
    return 0;
  }

  let start = matchStart;
  let used = 0;
  let idx = matchStart;
  while (idx > 0) {
    const prev = chars[idx - 1];
    if (!isCostToken(prev)) {
      idx -= 1;
      continue;
    }
    let tokenStart = idx - 1;
    let cost = 1;
    if (isWordChar(prev)) {
      while (tokenStart > 0 && isWordChar(chars[tokenStart - 1])) {
        tokenStart -= 1;
      }
      cost = Math.ceil((idx - tokenStart) / 4);
    }
    if (used + cost > prefixBudget) {
      break;
    }
    used += cost;
    start = tokenStart;
    idx = tokenStart;
  }

  while (start < matchStart && !isWordChar(chars[start]) && !isCjk(chars[start])) {
    start += 1;
  }
  return start;
}

function truncateSnippet(
  chars: readonly string[],
  queryTerms: ReadonlySet<string>,
  budget: number,
): string | null {
  if (budget < 2) {
    return null;
  }
  const start = chooseWindowStart(chars, queryTerms, budget);
  const prefix = start > 0 ? ELLIPSIS : "";
  const contentBudget = budget - prefix.length - 1;
  if (contentBudget <= 0) {
    return null;
  }

  let cut = start;
  let used = 0;
  let reachedEnd = true;
  let hardCut = false;
  let idx = start;
  while (idx < chars.length) {
    const ch = chars[idx];
    if (!isCostToken(ch)) {
      idx += 1;
      continue;
    }
    let tokenEnd = idx + 1;
    let cost = 1;
    if (isWordChar(ch)) {
      while (tokenEnd < chars.length && isWordChar(chars[tokenEnd])) {
        tokenEnd += 1;
      }
      cost = Math.ceil((tokenEnd - idx) / 4);
    }
    if (used + cost > contentBudget) {
      reachedEnd = false;
      if (used === 0) {
        cut = Math.min(chars.length, start + 4 * contentBudget);
        hardCut = true;
      }
      break;
    }
    used += cost;
    cut = tokenEnd;
    idx = tokenEnd;
  }

  if (cut === start) {
    return null;
  }

  if (
    !reachedEnd &&
    !hardCut &&
    cut < chars.length &&
    isWordChar(chars[cut - 1]) &&
    isWordChar(chars[cut])
  ) {
    let wordStart = cut;
    while (wordStart > start && isWordChar(chars[wordStart - 1])) {
      wordStart -= 1;
    }
    if (wordStart > start) {
      cut = wordStart;
    }
  }

  const body = pyStrip(chars.slice(start, cut).join(""));
  if (!body) {
    return null;
  }
  const suffix = reachedEnd ? "" : ELLIPSIS;
  const snippet = `${prefix}${body}${suffix}`;
  if (estimateTokens(snippet) > budget) {
    return null;
  }
  return snippet;
}

function fitSnippet(
  chars: readonly string[],
  cleanBody: string,
  queryTerms: ReadonlySet<string>,
  budget: number,
): string | null {
  if (cleanBody.length === 0) {
    return "";
  }
  if (budget <= 0) {
    return null;
  }
  if (estimateTokens(cleanBody) <= budget) {
    return cleanBody;
  }
  return truncateSnippet(chars, queryTerms, budget);
}

export class SearchEngine {
  readonly store: MemStore;
  readonly k1: number;
  readonly b: number;

  constructor(store: MemStore, options: SearchEngineOptions = {}) {
    if (!(store instanceof MemStore)) {
      throw new SearchError("store must be a MemStore instance");
    }
    if (!isPlainObject(options)) {
      throw new SearchError(`options must be a mapping, got ${typeName(options)}`);
    }
    const k1 = options.k1 ?? DEFAULT_K1;
    const b = options.b ?? DEFAULT_B;
    if (typeof k1 !== "number" || !Number.isFinite(k1) || k1 < 0) {
      throw new SearchError(`k1 must be a finite non-negative number, got ${describeValue(k1)}`);
    }
    if (typeof b !== "number" || !Number.isFinite(b) || b < 0 || b > 1) {
      throw new SearchError(`b must be a finite number in [0, 1], got ${describeValue(b)}`);
    }
    this.store = store;
    this.k1 = k1;
    this.b = b;
  }

  query(text: string, options: QueryOptions = {}): SearchResult[] {
    if (typeof text !== "string") {
      throw new SearchError(`text must be a string, got ${typeName(text)}`);
    }
    if (!isPlainObject(options)) {
      throw new SearchError(`options must be a mapping, got ${typeName(options)}`);
    }
    const limit = options.limit ?? 10;
    const includeTranscripts = options.includeTranscripts ?? false;
    const includeStale = options.includeStale === undefined ? false : options.includeStale;
    const expandWiki = options.expandWiki ?? true;
    const maxTokens = options.maxTokens ?? 2000;

    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0) {
      throw new SearchError(`limit must be a non-negative int, got ${describeValue(limit)}`);
    }
    if (typeof maxTokens !== "number" || !Number.isInteger(maxTokens) || maxTokens < 0) {
      throw new SearchError(
        `maxTokens must be a non-negative int, got ${describeValue(maxTokens)}`,
      );
    }
    if (typeof includeTranscripts !== "boolean") {
      throw new SearchError(
        `includeTranscripts must be a bool, got ${typeName(includeTranscripts)}`,
      );
    }
    if (typeof includeStale !== "boolean") {
      throw new SearchError(`includeStale must be a bool, got ${typeName(includeStale)}`);
    }
    if (typeof expandWiki !== "boolean") {
      throw new SearchError(`expandWiki must be a bool, got ${typeName(expandWiki)}`);
    }

    const queryTerms = tokenize(text);
    if (queryTerms.length === 0 || limit === 0 || maxTokens === 0) {
      return [];
    }

    const documents = loadDocuments(this.store, includeTranscripts, includeStale);
    const totalDocs = documents.length;
    if (totalDocs === 0) {
      return [];
    }

    const docFreq = new Map<string, number>();
    let totalLength = 0;
    for (const doc of documents) {
      for (const term of doc.termFreqs.keys()) {
        docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
      }
      totalLength += doc.length;
    }
    const avgdl = totalLength / totalDocs;

    const uniqueTerms = new Set(queryTerms);
    const scores = new Map<string, number>();
    for (const doc of documents) {
      let score = 0;
      for (const term of uniqueTerms) {
        const tf = doc.termFreqs.get(term) ?? 0;
        if (tf === 0) {
          continue;
        }
        const df = docFreq.get(term) ?? 0;
        const idf = Math.log(1.0 + (totalDocs - df + 0.5) / (df + 0.5));
        const lengthNorm = avgdl > 0 ? 1.0 - this.b + this.b * (doc.length / avgdl) : 1.0;
        score += (idf * (tf * (this.k1 + 1.0))) / (tf + this.k1 * lengthNorm);
      }
      if (score > 0.0) {
        scores.set(doc.docId, score);
      }
    }

    if (scores.size === 0) {
      return [];
    }

    if (expandWiki) {
      const wikiBySlug = new Map<string, SearchDocument>();
      for (const doc of documents) {
        if (doc.layer === "wiki") {
          wikiBySlug.set(doc.docId.slice("wiki:".length), doc);
        }
      }
      const directWikiHits: Array<[string, number]> = [];
      for (const [docId, score] of scores) {
        if (docId.startsWith("wiki:")) {
          directWikiHits.push([docId, score]);
        }
      }
      for (const [docId, parentScore] of directWikiHits) {
        const parent = wikiBySlug.get(docId.slice("wiki:".length));
        if (!parent) {
          continue;
        }
        const expandedScore = parentScore * WIKI_EXPANSION_DECAY;
        for (const targetSlug of parent.links) {
          const target = wikiBySlug.get(targetSlug);
          if (!target) {
            continue;
          }
          if (expandedScore > (scores.get(target.docId) ?? 0.0)) {
            scores.set(target.docId, expandedScore);
          }
        }
      }
    }

    const docsById = new Map(documents.map((doc) => [doc.docId, doc]));
    const ranked = Array.from(scores.entries()).sort((a, b) => {
      if (a[1] !== b[1]) {
        return b[1] > a[1] ? 1 : -1;
      }
      return compareCodePoints(a[0], b[0]);
    });

    const results: SearchResult[] = [];
    let remaining = maxTokens;
    for (const [docId, score] of ranked) {
      if (results.length >= limit || remaining <= 0) {
        break;
      }
      const doc = docsById.get(docId);
      if (!doc) {
        continue;
      }
      const snippet = fitSnippet(doc.chars, doc.cleanBody, uniqueTerms, remaining);
      if (snippet === null) {
        break;
      }
      remaining -= estimateTokens(snippet);
      results.push({
        doc_id: doc.docId,
        layer: doc.layer,
        title: doc.title,
        snippet,
        score,
        source_events: [...doc.sourceEvents],
      });
    }
    return results;
  }
}
