import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync, statSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

import { ContextManager, type BudgetUsage } from "./context.js";
import { listDreamRuns } from "./dream.js";
import { typeName } from "./llm/base.js";
import type { DreamRun, MemoryNote, NoteStatus, TranscriptEvent, WikiPage } from "./models.js";
import { NoteStore } from "./notes.js";
import { MemStore, SCHEMA_VERSION } from "./store.js";
import { TranscriptStore, type TranscriptStats } from "./transcripts.js";
import { WikiStore, type BloatCheck, type WikiGraph, type WikiLink } from "./wiki.js";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 8765;

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const INDEX_HTML_CANDIDATES = [
  "../web/index.html",
  "../../web/index.html",
  "../../../web/index.html",
].map((relative) => fileURLToPath(new URL(relative, import.meta.url)));

function isFile(target: string): boolean {
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

export const INDEX_HTML_PATH =
  INDEX_HTML_CANDIDATES.find((candidate) => isFile(candidate)) ?? INDEX_HTML_CANDIDATES[0];

const INLINE_SCRIPT_RE = /<script(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi;
const INLINE_STYLE_RE = /<style[^>]*>([\s\S]*?)<\/style>/gi;

const API_ROUTES: ReadonlyMap<string, (store: MemStore) => Record<string, unknown>> = new Map<
  string,
  (store: MemStore) => Record<string, unknown>
>([
  ["/api/overview", buildOverview],
  ["/api/transcripts", buildTranscripts],
  ["/api/notes", buildNotes],
  ["/api/wiki", buildWiki],
  ["/api/runs", buildRuns],
]);

export interface CreateServerOptions {
  host?: string;
  port?: number;
  indexPath?: string | URL;
}

export interface ServeOptions {
  host?: string;
  port?: number;
  indexPath?: string | URL;
}

export interface MemorySummary extends BudgetUsage {
  max_context_lines: number;
  max_context_bytes: number;
}

export interface OverviewPayload extends Record<string, unknown> {
  root: string;
  mem_dir: string;
  schema_version: number;
  prompt_profile: string;
  counts: {
    transcripts: number;
    sessions: number;
    notes: number;
    wiki: number;
    runs: number;
  };
  transcripts: TranscriptStats;
  notes_by_status: Record<"verified" | "unverified" | "stale", number>;
  memory: MemorySummary;
  memory_md: string;
  broken_links: string[];
  dangling_links: WikiLink[];
  bloat_check: BloatCheck;
  borges_ratio_warn: number;
  borges_warning: boolean;
  last_dream_run: DreamRun | null;
}

export interface TranscriptsPayload extends Record<string, unknown> {
  stats: TranscriptStats;
  sessions: Array<{
    session_id: string;
    event_count: number;
    chain_valid: boolean;
    events: TranscriptEvent[];
  }>;
}

export interface NotesPayload extends Record<string, unknown> {
  total: number;
  notes: MemoryNote[];
}

export interface WikiPayload extends Record<string, unknown> {
  pages: WikiPage[];
  graph: WikiGraph;
  dangling_links: WikiLink[];
  bloat_check: BloatCheck;
}

export interface RunsPayload extends Record<string, unknown> {
  total: number;
  runs: DreamRun[];
}

export class MemDashboardServer extends http.Server {
  readonly store: MemStore;
  readonly contentSecurityPolicy: string;
  readonly indexHtmlPath: string;

  constructor(
    store: MemStore,
    contentSecurityPolicy: string,
    indexHtmlPath: string,
    requestListener: http.RequestListener,
  ) {
    super(requestListener);
    this.store = store;
    this.contentSecurityPolicy = contentSecurityPolicy;
    this.indexHtmlPath = indexHtmlPath;
  }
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

function cspHash(source: string): string {
  const digest = createHash("sha256").update(source, "utf8").digest("base64");
  return `'sha256-${digest}'`;
}

export function buildContentSecurityPolicy(html: string): string {
  if (typeof html !== "string") {
    throw new Error(`html must be a str, got ${typeName(html)}`);
  }
  const scriptHashes = Array.from(html.matchAll(INLINE_SCRIPT_RE), (match) => cspHash(match[1] ?? ""));
  const styleHashes = Array.from(html.matchAll(INLINE_STYLE_RE), (match) => cspHash(match[1] ?? ""));
  const scriptSrc = scriptHashes.length > 0 ? ["script-src", ...scriptHashes].join(" ") : "script-src 'none'";
  const styleSrc = styleHashes.length > 0 ? ["style-src", ...styleHashes].join(" ") : "style-src 'none'";
  return [
    "default-src 'none'",
    scriptSrc,
    styleSrc,
    "connect-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

function memorySummary(store: MemStore, text: string): MemorySummary {
  const config = store.readConfig();
  const usage = new ContextManager(store).measure(text);
  return {
    ...usage,
    max_context_lines: config.max_context_lines,
    max_context_bytes: config.max_context_bytes,
  };
}

export function buildOverview(store: MemStore): OverviewPayload {
  const transcripts = new TranscriptStore(store);
  const transcriptStats = transcripts.stats();
  const notes = new NoteStore(store).list();
  const wiki = new WikiStore(store);
  const pages = wiki.list();
  const runs = listDreamRuns(store);
  const context = new ContextManager(store);
  const memoryMd = context.load(false);
  const config = store.readConfig();
  const bloat = wiki.bloatCheck();
  const countStatus = (status: NoteStatus): number => notes.filter((note) => note.status === status).length;
  return {
    root: store.root,
    mem_dir: store.memDir,
    schema_version: SCHEMA_VERSION,
    prompt_profile: config.prompt_profile,
    counts: {
      transcripts: transcriptStats.events,
      sessions: transcriptStats.sessions,
      notes: notes.length,
      wiki: pages.length,
      runs: runs.length,
    },
    transcripts: transcriptStats,
    notes_by_status: {
      verified: countStatus("verified"),
      unverified: countStatus("unverified"),
      stale: countStatus("stale"),
    },
    memory: memorySummary(store, memoryMd),
    memory_md: memoryMd,
    broken_links: context.brokenLinks(memoryMd),
    dangling_links: wiki.danglingLinks(),
    bloat_check: bloat,
    borges_ratio_warn: config.borges_ratio_warn,
    borges_warning: Boolean(bloat.borges_warning),
    last_dream_run: runs.length > 0 ? runs[runs.length - 1] : null,
  };
}

export function buildTranscripts(store: MemStore): TranscriptsPayload {
  const transcripts = new TranscriptStore(store);
  const sessions = transcripts.listSessions().map((sessionId) => {
    const events = transcripts.readSession(sessionId);
    return {
      session_id: sessionId,
      event_count: events.length,
      chain_valid: transcripts.verifyChain(sessionId),
      events,
    };
  });
  return { stats: transcripts.stats(), sessions };
}

export function buildNotes(store: MemStore): NotesPayload {
  const notes = new NoteStore(store).list();
  return { total: notes.length, notes };
}

export function buildWiki(store: MemStore): WikiPayload {
  const wiki = new WikiStore(store);
  return {
    pages: wiki.list(),
    graph: wiki.graph(),
    dangling_links: wiki.danglingLinks(),
    bloat_check: wiki.bloatCheck(),
  };
}

export function buildRuns(store: MemStore): RunsPayload {
  const runs = [...listDreamRuns(store)].reverse();
  return { total: runs.length, runs };
}

function sendBytes(
  res: http.ServerResponse,
  status: number,
  body: Buffer,
  contentType: string,
  csp: string,
  extraHeaders: Record<string, string> = {},
  includeBody = true,
): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  res.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": String(body.byteLength),
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": csp,
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  if (includeBody && body.byteLength > 0) {
    res.end(body);
  } else {
    res.end();
  }
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: Record<string, unknown>,
  csp: string,
  extraHeaders: Record<string, string> = {},
  includeBody = true,
): void {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  sendBytes(res, status, body, "application/json; charset=utf-8", csp, extraHeaders, includeBody);
}

function requestPath(rawUrl: string): string {
  const queryIndex = rawUrl.indexOf("?");
  const hashIndex = rawUrl.indexOf("#");
  let end = rawUrl.length;
  if (queryIndex !== -1) {
    end = Math.min(end, queryIndex);
  }
  if (hashIndex !== -1) {
    end = Math.min(end, hashIndex);
  }
  return rawUrl.slice(0, end);
}

function validatePort(port: unknown): number {
  if (typeof port !== "number" || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`port must be an integer between 0 and 65535, got ${describeValue(port)}`);
  }
  return port;
}

function validateHost(host: unknown): string {
  if (typeof host !== "string" || !host.trim()) {
    throw new Error(`host must be a non-empty string, got ${describeValue(host)}`);
  }
  return host;
}

function resolveIndexPath(indexPath: string | URL | undefined): string {
  if (indexPath === undefined) {
    return INDEX_HTML_PATH;
  }
  return indexPath instanceof URL ? fileURLToPath(indexPath) : String(indexPath);
}

export function createServer(store: MemStore, options: CreateServerOptions = {}): MemDashboardServer {
  if (!(store instanceof MemStore)) {
    throw new Error(`store must be a MemStore, got ${typeName(store)}`);
  }
  const host = validateHost(options.host ?? DEFAULT_HOST);
  const port = validatePort(options.port ?? 0);
  const htmlPath = resolveIndexPath(options.indexPath);
  let indexHtml: string;
  try {
    indexHtml = UTF8_DECODER.decode(readFileSync(htmlPath));
  } catch (err) {
    const error = new Error(`Dashboard HTML not found at ${htmlPath}`, { cause: err }) as NodeJS.ErrnoException;
    error.code = (err as NodeJS.ErrnoException | null)?.code ?? "ENOENT";
    throw error;
  }
  const indexBytes = Buffer.from(indexHtml, "utf8");
  const csp = buildContentSecurityPolicy(indexHtml);

  const server = new MemDashboardServer(store, csp, htmlPath, (req, res) => {
    req.resume();
    const method = req.method ?? "GET";
    const pathname = requestPath(req.url ?? "/");

    if (method !== "GET") {
      sendJson(
        res,
        405,
        { error: "Method not allowed: dashboard is read-only (GET only)" },
        csp,
        { Allow: "GET" },
        method !== "HEAD",
      );
      return;
    }

    if (pathname === "/" || pathname === "/index.html") {
      sendBytes(res, 200, indexBytes, "text/html; charset=utf-8", csp);
      return;
    }

    const builder = API_ROUTES.get(pathname);
    if (builder === undefined) {
      sendJson(res, 404, { error: `Not found: ${pathname}` }, csp);
      return;
    }

    try {
      const payload = builder(store);
      sendJson(res, 200, payload, csp);
    } catch (err) {
      sendJson(
        res,
        500,
        { error: `Failed to read store: ${err instanceof Error ? err.message : String(err)}` },
        csp,
      );
    }
  });

  const originalListen = server.listen.bind(server) as (...args: unknown[]) => http.Server;
  server.listen = function listen(
    this: MemDashboardServer,
    ...args: unknown[]
  ): http.Server {
    if (this.listening) {
      const callback = args.find((arg): arg is () => void => typeof arg === "function");
      if (callback !== undefined) {
        queueMicrotask(callback);
      }
      return this;
    }
    if (args.length === 0) {
      return originalListen(port, host);
    }
    if (typeof args[0] === "function") {
      return originalListen(port, host, args[0] as () => void);
    }
    return originalListen(...args);
  } as typeof server.listen;

  server.listen(port, host);
  return server;
}

function formatUrlHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

export async function serve(store: MemStore, options: ServeOptions = {}): Promise<void> {
  const host = validateHost(options.host ?? DEFAULT_HOST);
  const port = validatePort(options.port ?? DEFAULT_PORT);
  const server = createServer(store, { host, port, indexPath: options.indexPath });

  try {
    await once(server, "listening");
    const address = server.address() as AddressInfo | string | null;
    const boundHost = typeof address === "object" && address !== null ? address.address : host;
    const boundPort = typeof address === "object" && address !== null ? address.port : port;
    process.stdout.write(
      `Serving Mem dashboard at http://${formatUrlHost(boundHost)}:${boundPort} ` +
        `(root=${store.root}, read-only; Ctrl+C to stop)\n`,
    );

    await new Promise<void>((resolve, reject) => {
      let stopping = false;
      const cleanup = (): void => {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
        server.off("close", onClose);
        server.off("error", onError);
      };
      const onClose = (): void => {
        cleanup();
        resolve();
      };
      const onError = (err: Error): void => {
        cleanup();
        reject(err);
      };
      const onSignal = (): void => {
        if (stopping) {
          return;
        }
        stopping = true;
        process.stdout.write("\nStopped Mem dashboard.\n");
        server.close();
        server.closeAllConnections();
      };
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
      server.once("close", onClose);
      server.once("error", onError);
    });
  } finally {
    if (server.listening) {
      server.close();
      server.closeAllConnections();
    }
  }
}
