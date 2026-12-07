import { once } from "node:events";
import type { Readable, Writable } from "node:stream";

import { SessionCapture } from "./capture.js";
import { PROMPT_PROFILES } from "./config.js";
import { ContextManager, extractLinks } from "./context.js";
import { listDreamRuns, rollbackDream, runDream } from "./dream.js";
import { createDreamer, type DreamerProvider } from "./llm/index.js";
import {
  EVENT_KINDS,
  NOTE_STATUSES,
  ROLES,
  isValidSlug,
  type EventKind,
  type NoteStatus,
  type Role,
} from "./models.js";
import { NoteStore } from "./notes.js";
import { SearchEngine } from "./search.js";
import { MemStore, SCHEMA_VERSION } from "./store.js";
import { TranscriptStore } from "./transcripts.js";
import { INDEX_SLUG, WikiNotFoundError, WikiStore, summarizeBody } from "./wiki.js";

export const MCP_PROTOCOL_VERSION = "2024-11-05";
export const SUPPORTED_PROTOCOL_VERSIONS: ReadonlySet<string> = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
]);
export const MCP_SERVER_NAME = "agent-mem";
export const MCP_SERVER_VERSION = "0.2.0";
export const DREAM_PROVIDERS = ["scripted", "openai", "kimi", "claude"] as const;

export interface McpServerOptions {
  /** Default Dreamer backend for mem_dream when the call omits `provider` (default: "scripted"). */
  provider?: string;
  /** Input stream (defaults to process.stdin). */
  stdin?: Readable;
  /** Output stream for JSON-RPC frames only (defaults to process.stdout). */
  stdout?: Writable;
  /** Diagnostics stream (defaults to process.stderr). */
  stderr?: Writable;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpTextContent {
  type: "text";
  text: string;
}

export interface McpToolResult {
  content: McpTextContent[];
  isError?: boolean;
}

export interface McpResourceDefinition {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

export interface McpResourceContent {
  uri: string;
  mimeType: string;
  text: string;
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: unknown;
}

const JSON_RPC_PARSE_ERROR = -32700;
const JSON_RPC_INVALID_REQUEST = -32600;
const JSON_RPC_METHOD_NOT_FOUND = -32601;
const JSON_RPC_INVALID_PARAMS = -32602;
const JSON_RPC_INTERNAL_ERROR = -32603;
const JSON_RPC_RESOURCE_NOT_FOUND = -32002;

const MEMORY_RESOURCE_URI = "mem://memory";
const WIKI_RESOURCE_PREFIX = "mem://wiki/";

export const MCP_TOOLS: readonly McpToolDefinition[] = Object.freeze([
  {
    name: "mem_context",
    description:
      "Load the bounded MEMORY.md context, budget usage, and session-start prompt for this project.",
    inputSchema: {
      type: "object",
      properties: {
        profile: {
          type: "string",
          enum: [...PROMPT_PROFILES],
          description: "Optional online prompt profile override (defaults to store config).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "mem_search",
    description:
      "Search memory notes, wiki pages, and optionally raw transcripts using BM25 with wiki link expansion.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query text." },
        limit: {
          type: "integer",
          minimum: 0,
          default: 10,
          description: "Maximum number of results to return.",
        },
        max_tokens: {
          type: "integer",
          minimum: 0,
          default: 2000,
          description: "Total estimated-token budget for returned snippets.",
        },
        include_transcripts: {
          type: "boolean",
          default: false,
          description: "Include raw transcript events in search results.",
        },
        include_stale: {
          type: "boolean",
          default: false,
          description: "Include archived stale notes in search results.",
        },
        expand_wiki: {
          type: "boolean",
          default: true,
          description: "Expand direct wiki hits to 1-hop linked wiki pages.",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "mem_log",
    description:
      "Append a tamper-evident SHA-256 chained event to a session transcript (Layer 1 ground truth).",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Path-safe session identifier." },
        role: { type: "string", enum: [...ROLES] },
        kind: { type: "string", enum: [...EVENT_KINDS] },
        content: { type: "string", description: "Raw event content." },
        metadata: {
          type: "object",
          description: "Optional JSON metadata (use string, integer, or boolean values).",
        },
      },
      required: ["session_id", "role", "kind", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "mem_note_add",
    description:
      "Save a concise memory note with provenance (Layer 2). Record confirmed rules and pitfalls, not transient state.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session identifier this note came from." },
        body: { type: "string", description: "Markdown note body." },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Topic tags used for wiki consolidation.",
        },
        source_events: {
          type: "array",
          items: { type: "string" },
          description: "Transcript event refs such as 'sess-1:evt_000001'.",
        },
        status: {
          type: "string",
          enum: [...NOTE_STATUSES],
          default: "unverified",
          description: "Verification status (default: unverified).",
        },
        verified: {
          type: "boolean",
          description: "Shortcut for status='verified' when true and status is omitted.",
        },
      },
      required: ["session_id", "body"],
      additionalProperties: false,
    },
  },
  {
    name: "mem_note_list",
    description: "List memory notes, optionally filtered by verification status.",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: [...NOTE_STATUSES],
          description: "Filter by note status; omit to list all notes.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "mem_dream",
    description:
      "Run the offline 3-stage Dreaming pipeline (audit -> consolidate -> curate) with an automatic pre-dream snapshot.",
    inputSchema: {
      type: "object",
      properties: {
        provider: {
          type: "string",
          enum: [...DREAM_PROVIDERS],
          description: "Dreamer backend; defaults to the server provider or 'scripted'.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "mem_rollback",
    description: "Restore the pre-dream snapshot for a dream run ID.",
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "Dream run ID to roll back." },
      },
      required: ["run_id"],
      additionalProperties: false,
    },
  },
  {
    name: "mem_status",
    description:
      "Show store counts, MEMORY.md budget usage, broken/dangling links, Borges bloat check, and last dream run.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "mem_wiki_read",
    description:
      "Read a full wiki topic page by slug, including body, provenance, and outbound wiki links.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string", description: "Wiki topic slug (without .md)." },
      },
      required: ["slug"],
      additionalProperties: false,
    },
  },
  {
    name: "mem_wiki_list",
    description:
      "List all wiki topic pages with summaries, link counts, provenance counts, dangling links, and Borges bloat check.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "mem_feedback",
    description:
      "Record user confirmation or correction feedback in a session transcript and update cited memory notes (verified if correct, stale if incorrect).",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Path-safe session identifier." },
        content: { type: "string", description: "Feedback or correction message." },
        correct: {
          type: "boolean",
          description: "True to verify cited notes; false to mark them stale.",
        },
        note_ids: {
          type: "array",
          items: { type: "string" },
          description: "Optional memory note IDs to update with this feedback.",
        },
      },
      required: ["session_id", "content", "correct"],
      additionalProperties: false,
    },
  },
]);

const TOOL_NAMES: ReadonlySet<string> = new Set(MCP_TOOLS.map((tool) => tool.name));

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function coerceArguments(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) {
    return {};
  }
  if (!isPlainObject(raw)) {
    throw new Error("tool arguments must be a JSON object");
  }
  return raw;
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string") {
    throw new Error(`'${key}' must be a string`);
  }
  return value;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Error(`'${key}' must be a string`);
  }
  return value;
}

function requireBoolean(args: Record<string, unknown>, key: string): boolean {
  const value = args[key];
  if (typeof value !== "boolean") {
    throw new Error(`'${key}' must be a boolean`);
  }
  return value;
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw new Error(`'${key}' must be a boolean`);
  }
  return value;
}

function optionalNonNegativeInt(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`'${key}' must be a non-negative integer`);
  }
  return value;
}

function optionalStringArray(args: Record<string, unknown>, key: string): string[] | undefined {
  const value = args[key];
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`'${key}' must be an array of strings`);
  }
  return value as string[];
}

function optionalEnum<T extends string>(
  args: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
): T | undefined {
  const value = optionalString(args, key);
  if (value === undefined) {
    return undefined;
  }
  if (!(allowed as readonly string[]).includes(value)) {
    throw new Error(`'${key}' must be one of ${JSON.stringify(allowed)}, got ${JSON.stringify(value)}`);
  }
  return value as T;
}

function optionalMetadata(args: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const value = args[key];
  if (value === undefined) {
    return undefined;
  }
  if (!isPlainObject(value)) {
    throw new Error(`'${key}' must be a JSON object`);
  }
  return value;
}

function memoryStatus(store: MemStore): Record<string, unknown> {
  const transcriptStats = new TranscriptStore(store).stats();
  const notes = new NoteStore(store).list();
  const wiki = new WikiStore(store);
  const pages = wiki.list();
  const runs = listDreamRuns(store);
  const context = new ContextManager(store);
  const rawMemory = context.load(false);
  const usage = context.measure(rawMemory);
  const config = store.readConfig();
  const bloat = wiki.bloatCheck();
  const notesByStatus: Record<string, number> = {};
  for (const status of NOTE_STATUSES) {
    notesByStatus[status] = notes.filter((note) => note.status === status).length;
  }
  return {
    root: store.root,
    mem_dir: store.memDir,
    schema_version: SCHEMA_VERSION,
    counts: {
      transcripts: transcriptStats.events,
      sessions: transcriptStats.sessions,
      notes: notes.length,
      wiki: pages.length,
      runs: runs.length,
    },
    transcripts: transcriptStats,
    notes_by_status: notesByStatus,
    memory: {
      ...usage,
      max_context_lines: config.max_context_lines,
      max_context_bytes: config.max_context_bytes,
    },
    broken_links: context.brokenLinks(rawMemory),
    dangling_links: wiki.danglingLinks(),
    bloat_check: bloat,
    borges_warning: Boolean(bloat.borges_warning),
    last_dream_run: runs.length > 0 ? runs[runs.length - 1] : null,
  };
}

async function callTool(
  store: MemStore,
  defaultProvider: string,
  name: string,
  rawArgs: unknown,
): Promise<unknown> {
  const args = coerceArguments(rawArgs);
  switch (name) {
    case "mem_context": {
      const profile = optionalEnum(args, "profile", PROMPT_PROFILES);
      return new SessionCapture(store).sessionStart(profile ?? null);
    }
    case "mem_search": {
      const query = requireString(args, "query");
      return new SearchEngine(store).query(query, {
        limit: optionalNonNegativeInt(args, "limit"),
        maxTokens: optionalNonNegativeInt(args, "max_tokens"),
        includeTranscripts: optionalBoolean(args, "include_transcripts"),
        includeStale: optionalBoolean(args, "include_stale"),
        expandWiki: optionalBoolean(args, "expand_wiki"),
      });
    }
    case "mem_log": {
      const sessionId = requireString(args, "session_id");
      const role = requireString(args, "role") as Role;
      const kind = requireString(args, "kind") as EventKind;
      const content = requireString(args, "content");
      const metadata = optionalMetadata(args, "metadata");
      return new SessionCapture(store).recordEvent(sessionId, role, kind, content, metadata);
    }
    case "mem_note_add": {
      const sessionId = requireString(args, "session_id");
      const body = requireString(args, "body");
      const tags = optionalStringArray(args, "tags");
      const sourceEvents = optionalStringArray(args, "source_events");
      const status = optionalEnum(args, "status", NOTE_STATUSES);
      const verified = optionalBoolean(args, "verified");
      if (status !== undefined && verified !== undefined && (status === "verified") !== verified) {
        throw new Error("'status' and 'verified' specify conflicting note statuses");
      }
      const resolvedStatus: NoteStatus = status ?? (verified === true ? "verified" : "unverified");
      return new NoteStore(store).create({
        body,
        sessionId,
        tags,
        sourceEvents,
        status: resolvedStatus,
      });
    }
    case "mem_note_list": {
      const status = optionalEnum(args, "status", NOTE_STATUSES);
      return new NoteStore(store).list(status ?? null);
    }
    case "mem_dream": {
      const provider = optionalEnum(args, "provider", DREAM_PROVIDERS) ?? (defaultProvider as DreamerProvider);
      const dreamer = createDreamer(provider);
      return await runDream(store, dreamer);
    }
    case "mem_rollback": {
      const runId = requireString(args, "run_id");
      return await rollbackDream(store, runId);
    }
    case "mem_status": {
      return memoryStatus(store);
    }
    case "mem_wiki_read": {
      const slug = requireString(args, "slug");
      const page = new WikiStore(store).get(slug);
      return {
        ...page,
        links: extractLinks(page.body),
      };
    }
    case "mem_wiki_list": {
      const wiki = new WikiStore(store);
      const pages = wiki.list().map((page) => ({
        slug: page.slug,
        title: page.title,
        summary: summarizeBody(page.body),
        link_count: extractLinks(page.body).length,
        source_notes_count: page.source_notes.length,
        updated_at: page.updated_at,
      }));
      return {
        pages,
        dangling_links: wiki.danglingLinks(),
        bloat_check: wiki.bloatCheck(),
      };
    }
    case "mem_feedback": {
      const sessionId = requireString(args, "session_id");
      const content = requireString(args, "content");
      const correct = requireBoolean(args, "correct");
      const noteIds = optionalStringArray(args, "note_ids");
      const event = new SessionCapture(store).recordFeedback({
        sessionId,
        content,
        correct,
        noteIds,
      });
      const notes = new NoteStore(store);
      const updatedNoteIds = Array.isArray(event.metadata.note_ids)
        ? (event.metadata.note_ids as string[])
        : [];
      const updatedNotes = updatedNoteIds.map((id) => {
        const note = notes.get(id);
        return {
          id: note.id,
          status: note.status,
          source_events: note.source_events,
        };
      });
      return {
        event,
        correct,
        updated_notes: updatedNotes,
      };
    }
    default:
      throw new Error(`Unknown tool: ${JSON.stringify(name)}`);
  }
}

class ResourceNotFoundError extends Error {
  readonly uri: string;

  constructor(uri: string) {
    super(`Resource not found: ${uri}`);
    this.name = "ResourceNotFoundError";
    this.uri = uri;
  }
}

function listResources(store: MemStore): McpResourceDefinition[] {
  const resources: McpResourceDefinition[] = [
    {
      uri: MEMORY_RESOURCE_URI,
      name: "MEMORY.md",
      description: "Bounded session-start memory index",
      mimeType: "text/markdown",
    },
  ];
  for (const page of new WikiStore(store).list()) {
    resources.push({
      uri: `${WIKI_RESOURCE_PREFIX}${page.slug}`,
      name: page.title,
      description: summarizeBody(page.body),
      mimeType: "text/markdown",
    });
  }
  return resources;
}

function readResource(store: MemStore, uri: string): McpResourceContent {
  if (uri === MEMORY_RESOURCE_URI) {
    return {
      uri: MEMORY_RESOURCE_URI,
      mimeType: "text/markdown",
      text: new ContextManager(store).load(false),
    };
  }
  if (uri.startsWith(WIKI_RESOURCE_PREFIX)) {
    const slug = uri.slice(WIKI_RESOURCE_PREFIX.length);
    if (!isValidSlug(slug) || slug === INDEX_SLUG) {
      throw new ResourceNotFoundError(uri);
    }
    try {
      const page = new WikiStore(store).get(slug);
      return {
        uri,
        mimeType: "text/markdown",
        text: page.body,
      };
    } catch (err) {
      if (err instanceof WikiNotFoundError) {
        throw new ResourceNotFoundError(uri);
      }
      throw err;
    }
  }
  throw new ResourceNotFoundError(uri);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isValidId(value: unknown): value is string | number | null {
  return value === null || typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function toolResult(result: unknown): McpToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
  };
}

function toolError(message: string): McpToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify({ error: message }, null, 2) }],
    isError: true,
  };
}

export async function runMcpServer(
  store: MemStore,
  options: McpServerOptions = {},
): Promise<number> {
  if (!(store instanceof MemStore)) {
    throw new Error("store must be a MemStore instance");
  }
  if (
    options.provider !== undefined &&
    (typeof options.provider !== "string" ||
      !(DREAM_PROVIDERS as readonly string[]).includes(options.provider))
  ) {
    throw new Error(
      `provider must be one of ${JSON.stringify(DREAM_PROVIDERS)}, got ${JSON.stringify(options.provider)}`,
    );
  }
  const input = options.stdin ?? process.stdin;
  const output = options.stdout ?? process.stdout;
  const diagnostics = options.stderr ?? process.stderr;
  const defaultProvider = options.provider ?? "scripted";

  const writeFrame = async (payload: Record<string, unknown>): Promise<void> => {
    const line = `${JSON.stringify(payload)}\n`;
    if (!output.write(line)) {
      await once(output, "drain");
    }
  };

  const respondResult = (id: string | number | null, result: unknown): Promise<void> =>
    writeFrame({ jsonrpc: "2.0", id, result });

  const respondError = (
    id: string | number | null,
    code: number,
    message: string,
    data?: unknown,
  ): Promise<void> =>
    writeFrame({
      jsonrpc: "2.0",
      id,
      error: data === undefined ? { code, message } : { code, message, data },
    });

  const handleRequest = async (request: JsonRpcRequest): Promise<void> => {
    const isNotification = !("id" in request);
    const id = isNotification ? null : (request.id ?? null);
    const { method } = request;

    try {
      switch (method) {
        case "initialize": {
          if (isNotification) {
            return;
          }
          const params = request.params;
          if (params !== undefined && params !== null && !isPlainObject(params)) {
            await respondError(id, JSON_RPC_INVALID_PARAMS, "Invalid params");
            return;
          }
          const requested =
            isPlainObject(params) &&
            typeof params.protocolVersion === "string" &&
            SUPPORTED_PROTOCOL_VERSIONS.has(params.protocolVersion)
              ? params.protocolVersion
              : MCP_PROTOCOL_VERSION;
          await respondResult(id, {
            protocolVersion: requested,
            capabilities: { tools: {}, resources: {} },
            serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
          });
          return;
        }

        case "notifications/initialized":
          return;

        case "ping":
          if (!isNotification) {
            await respondResult(id, {});
          }
          return;

        case "tools/list":
          if (!isNotification) {
            await respondResult(id, { tools: MCP_TOOLS });
          }
          return;

        case "tools/call": {
          if (isNotification) {
            return;
          }
          const params = request.params;
          if (!isPlainObject(params) || typeof params.name !== "string" || !params.name) {
            await respondError(id, JSON_RPC_INVALID_PARAMS, "Invalid params: 'name' must be a non-empty string");
            return;
          }
          if (
            params.arguments !== undefined &&
            params.arguments !== null &&
            !isPlainObject(params.arguments)
          ) {
            await respondError(id, JSON_RPC_INVALID_PARAMS, "Invalid params: 'arguments' must be an object");
            return;
          }
          if (!TOOL_NAMES.has(params.name)) {
            await respondResult(id, toolError(`Unknown tool: ${JSON.stringify(params.name)}`));
            return;
          }
          try {
            const result = await callTool(store, defaultProvider, params.name, params.arguments);
            await respondResult(id, toolResult(result));
          } catch (err) {
            await respondResult(id, toolError(errorMessage(err)));
          }
          return;
        }

        case "resources/list": {
          if (isNotification) {
            return;
          }
          const params = request.params;
          if (params !== undefined && params !== null && !isPlainObject(params)) {
            await respondError(id, JSON_RPC_INVALID_PARAMS, "Invalid params");
            return;
          }
          await respondResult(id, { resources: listResources(store) });
          return;
        }

        case "resources/read": {
          if (isNotification) {
            return;
          }
          const params = request.params;
          if (!isPlainObject(params) || typeof params.uri !== "string" || !params.uri) {
            await respondError(id, JSON_RPC_INVALID_PARAMS, "Invalid params: 'uri' must be a non-empty string");
            return;
          }
          try {
            const content = readResource(store, params.uri);
            await respondResult(id, { contents: [content] });
          } catch (err) {
            if (err instanceof ResourceNotFoundError) {
              await respondError(id, JSON_RPC_RESOURCE_NOT_FOUND, err.message, { uri: err.uri });
              return;
            }
            throw err;
          }
          return;
        }

        default:
          if (isNotification || method.startsWith("notifications/")) {
            return;
          }
          await respondError(id, JSON_RPC_METHOD_NOT_FOUND, "Method not found", { method });
      }
    } catch (err) {
      diagnostics.write(`mem mcp: ${errorMessage(err)}\n`);
      if (!isNotification) {
        await respondError(id, JSON_RPC_INTERNAL_ERROR, "Internal error");
      }
    }
  };

  const handleLine = async (rawLine: string): Promise<void> => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.trim() === "") {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      await respondError(null, JSON_RPC_PARSE_ERROR, "Parse error");
      return;
    }

    if (!isPlainObject(parsed)) {
      await respondError(null, JSON_RPC_INVALID_REQUEST, "Invalid Request");
      return;
    }
    if (
      parsed.jsonrpc !== "2.0" ||
      typeof parsed.method !== "string" ||
      !parsed.method ||
      ("id" in parsed && !isValidId(parsed.id))
    ) {
      const id = "id" in parsed && isValidId(parsed.id) ? parsed.id : null;
      await respondError(id, JSON_RPC_INVALID_REQUEST, "Invalid Request");
      return;
    }

    await handleRequest(parsed as unknown as JsonRpcRequest);
  };

  await new Promise<void>((resolve, reject) => {
    let buffer = "";
    let settled = false;
    let queue = Promise.resolve();
    const decoder = new TextDecoder("utf-8", { fatal: false });

    const enqueue = (line: string): void => {
      queue = queue.then(() => handleLine(line)).catch((err: unknown) => {
        diagnostics.write(`mem mcp: ${errorMessage(err)}\n`);
      });
    };

    const cleanup = (): void => {
      input.off("data", onData);
      input.off("end", onEnd);
      input.off("close", onClose);
      input.off("error", onError);
    };

    const finish = (err?: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      queue.then(
        () => {
          if (err !== undefined) {
            reject(err instanceof Error ? err : new Error(String(err)));
          } else {
            resolve();
          }
        },
        (queueErr: unknown) => {
          reject(queueErr instanceof Error ? queueErr : new Error(String(queueErr)));
        },
      );
    };

    const flush = (): void => {
      if (buffer.length > 0) {
        const tail = buffer;
        buffer = "";
        enqueue(tail);
      }
    };

    function onData(chunk: Buffer | string): void {
      buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        enqueue(line);
        newlineIndex = buffer.indexOf("\n");
      }
    }

    function onEnd(): void {
      buffer += decoder.decode();
      flush();
      finish();
    }

    function onClose(): void {
      flush();
      finish();
    }

    function onError(err: Error): void {
      finish(err);
    }

    input.on("data", onData);
    input.on("end", onEnd);
    input.on("close", onClose);
    input.on("error", onError);
    input.resume();
  });

  return 0;
}
