import { pyStrip } from "../frontmatter.js";

export const DREAM_STAGES = ["audit", "consolidate", "curate"] as const;
export type DreamStage = (typeof DREAM_STAGES)[number];

export const SYSTEM_PROMPT =
  "You are the offline Dreaming engine for a four-layer agent memory system " +
  "(transcripts, notes, wiki, bounded MEMORY.md). " +
  "Return ONLY one valid JSON object matching the requested stage schema. " +
  "Preserve note IDs and session:event provenance citations verbatim.";

export type MaybePromise<T> = T | Promise<T>;

export interface Dreamer {
  completeJson(stage: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export class DreamerError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "DreamerError";
  }
}

const FENCED_BLOCK_RE = /```([^\r\n`]*?)(?:\r?\n|[ \t]+)([\s\S]*?)```/g;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function typeName(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  return typeof value;
}

export function describeValue(value: unknown): string {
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

export function requireStageAndPayload(
  stage: unknown,
  payload: unknown,
): asserts stage is string {
  if (typeof stage !== "string" || !pyStrip(stage)) {
    throw new Error(`stage must be a non-empty string, got ${describeValue(stage)}`);
  }
  if (!isPlainObject(payload)) {
    throw new Error(`payload must be a dict, got ${typeName(payload)}`);
  }
}

function requirePositiveFinite(name: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number, got ${describeValue(value)}`);
  }
  return value;
}

export function resolveTimeoutSeconds(
  timeout: unknown,
  timeoutMs: unknown,
  defaultSeconds: number,
): number {
  let seconds: number;
  if (timeoutMs !== undefined && timeoutMs !== null) {
    seconds = requirePositiveFinite("timeoutMs", timeoutMs) / 1000;
  } else if (timeout !== undefined && timeout !== null) {
    seconds = requirePositiveFinite("timeout", timeout);
  } else {
    seconds = defaultSeconds;
  }
  if (seconds * 1000 > Number.MAX_SAFE_INTEGER) {
    throw new Error(`timeout is too large, got ${describeValue(seconds)}`);
  }
  return seconds;
}

export function timeoutToMs(timeoutSeconds: number): number {
  return Math.max(1, Math.ceil(timeoutSeconds * 1000));
}

export function isTimeoutError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) {
    return false;
  }
  const { name, code, message } = err as { name?: unknown; code?: unknown; message?: unknown };
  if (name === "TimeoutError" || name === "AbortError") {
    return true;
  }
  if (
    code === "ABORT_ERR" ||
    code === "ETIMEDOUT" ||
    code === "UND_ERR_HEADERS_TIMEOUT" ||
    code === "UND_ERR_BODY_TIMEOUT" ||
    code === "UND_ERR_CONNECT_TIMEOUT"
  ) {
    return true;
  }
  return typeof message === "string" && /timed?\s*out|timeout/i.test(message);
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message && !err.message.includes(cause.message)) {
      return `${err.message}: ${cause.message}`;
    }
    return err.message;
  }
  return String(err);
}

export function redactSecret(text: string, secret: string | undefined): string {
  if (!secret) {
    return text;
  }
  return text.split(secret).join("[REDACTED]");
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

function serializePromptJson(value: unknown, indentLevel: number, ancestors: Set<object>): string {
  if (value === null) {
    return "null";
  }
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) {
        throw new Error(`non-finite number ${value}`);
      }
      return JSON.stringify(value);
    case "string":
      return JSON.stringify(value);
    case "object": {
      if (ancestors.has(value)) {
        throw new Error("circular reference detected");
      }
      ancestors.add(value);
      try {
        const pad = "  ".repeat(indentLevel + 1);
        const closingPad = "  ".repeat(indentLevel);
        if (Array.isArray(value)) {
          if (value.length === 0) {
            return "[]";
          }
          const items = value.map(
            (item) => `${pad}${serializePromptJson(item, indentLevel + 1, ancestors)}`,
          );
          return `[\n${items.join(",\n")}\n${closingPad}]`;
        }
        if (!isPlainObject(value)) {
          throw new Error(`unsupported object ${typeName(value)}`);
        }
        const keys = Object.keys(value).sort(compareCodePoints);
        if (keys.length === 0) {
          return "{}";
        }
        const entries = keys.map(
          (key) =>
            `${pad}${JSON.stringify(key)}: ${serializePromptJson(value[key], indentLevel + 1, ancestors)}`,
        );
        return `{\n${entries.join(",\n")}\n${closingPad}}`;
      } finally {
        ancestors.delete(value);
      }
    }
    default:
      throw new Error(`unsupported type ${typeof value}`);
  }
}

export function buildStagePrompt(stage: string, payload: Record<string, unknown>): string {
  requireStageAndPayload(stage, payload);
  let rendered: string;
  try {
    rendered = serializePromptJson(payload, 0, new Set());
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new DreamerError(
      `Payload for stage ${JSON.stringify(stage)} is not JSON-serializable: ${detail}`,
      { cause: err },
    );
  }
  return (
    `Dreaming stage: ${stage}\n\n` +
    "Return ONLY a single valid JSON object for this stage " +
    "(raw JSON or a ```json fenced block; no commentary).\n\n" +
    `Payload:\n${rendered}\n`
  );
}

function requireObject(value: unknown, source: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new DreamerError(`Expected a JSON object from ${source}, got ${typeName(value)}`);
  }
  return value;
}

function findBalancedObjectEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{" || ch === "[") {
      depth += 1;
    } else if (ch === "}" || ch === "]") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
      if (depth < 0) {
        return -1;
      }
    }
  }
  return -1;
}

export function extractJson(text: string): Record<string, unknown> {
  if (typeof text !== "string") {
    throw new DreamerError(`Expected response text as str, got ${typeName(text)}`);
  }
  const stripped = pyStrip(text);
  if (!stripped) {
    throw new DreamerError("Cannot extract JSON from an empty response");
  }

  try {
    return requireObject(JSON.parse(stripped), "response");
  } catch (err) {
    if (err instanceof DreamerError) {
      throw err;
    }
  }

  let lastError: Error | undefined;
  for (const match of stripped.matchAll(FENCED_BLOCK_RE)) {
    const language = pyStrip(match[1]).toLowerCase();
    if (language !== "" && language !== "json") {
      continue;
    }
    const candidate = pyStrip(match[2]);
    if (!candidate) {
      continue;
    }
    try {
      return requireObject(JSON.parse(candidate), "fenced block");
    } catch (err) {
      if (err instanceof DreamerError) {
        throw err;
      }
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }

  for (let index = 0; index < stripped.length; index += 1) {
    if (stripped[index] !== "{") {
      continue;
    }
    const end = findBalancedObjectEnd(stripped, index);
    if (end < 0) {
      lastError = new Error("Unterminated JSON object");
      continue;
    }
    try {
      return requireObject(JSON.parse(stripped.slice(index, end + 1)), "response");
    } catch (err) {
      if (err instanceof DreamerError) {
        throw err;
      }
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }

  const detail = lastError ? `: ${lastError.message}` : "";
  const snippet = Array.from(stripped).slice(0, 200).join("");
  throw new DreamerError(
    `No valid JSON object found in response${detail} (snippet: ${JSON.stringify(snippet)})`,
  );
}
