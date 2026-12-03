import { readFileSync, statSync } from "node:fs";
import path from "node:path";

import { pyStrip } from "./frontmatter.js";
import { estimateTokens, isValidSlug } from "./models.js";
import { atomicWriteText, MemStore } from "./store.js";

export const WIKI_LINK_RE = /\[\[([^\[\]|\r\n]+)(?:\|[^\[\]\r\n]*)?\]\]/g;

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export interface BudgetUsage {
  lines: number;
  bytes: number;
  estimated_tokens: number;
  within_lines: boolean;
  within_bytes: boolean;
  within_budget: boolean;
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

function requireText(text: unknown): string {
  if (typeof text !== "string") {
    throw new Error(`text must be a str, got ${typeName(text)}`);
  }
  return text;
}

function isBudgetUsage(value: unknown): value is BudgetUsage {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const usage = value as Record<string, unknown>;
  const counters = [usage.lines, usage.bytes, usage.estimated_tokens];
  if (
    !counters.every(
      (counter) => typeof counter === "number" && Number.isInteger(counter) && counter >= 0,
    )
  ) {
    return false;
  }
  if (
    typeof usage.within_lines !== "boolean" ||
    typeof usage.within_bytes !== "boolean" ||
    typeof usage.within_budget !== "boolean"
  ) {
    return false;
  }
  return usage.within_budget === (usage.within_lines && usage.within_bytes);
}

export class BudgetExceededError extends Error {
  readonly usage: BudgetUsage;

  constructor(usage: BudgetUsage, message?: string) {
    if (!isBudgetUsage(usage)) {
      throw new Error("usage must be a BudgetUsage");
    }
    if (message !== undefined && typeof message !== "string") {
      throw new Error(`message must be a str, got ${typeName(message)}`);
    }
    let detailMessage = message;
    if (detailMessage === undefined) {
      const parts: string[] = [];
      if (!usage.within_lines) {
        parts.push(`lines=${usage.lines}`);
      }
      if (!usage.within_bytes) {
        parts.push(`bytes=${usage.bytes}`);
      }
      const detail = parts.length > 0 ? parts.join(", ") : "within_budget=False";
      detailMessage = `MEMORY.md exceeds context budget (${detail})`;
    }
    super(detailMessage);
    this.name = "BudgetExceededError";
    this.usage = usage;
  }
}

export function countLines(text: string): number {
  requireText(text);
  if (text.length === 0) {
    return 0;
  }
  let newlines = 0;
  for (let idx = text.indexOf("\n"); idx !== -1; idx = text.indexOf("\n", idx + 1)) {
    newlines += 1;
  }
  return newlines + (text.endsWith("\n") ? 0 : 1);
}

export function extractLinks(text: string): string[] {
  requireText(text);
  const targets: string[] = [];
  for (const match of text.matchAll(WIKI_LINK_RE)) {
    const target = pyStrip(match[1] ?? "");
    if (target) {
      targets.push(target);
    }
  }
  return targets;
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

function isFile(target: string): boolean {
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

export class ContextManager {
  readonly store: MemStore;

  constructor(store: MemStore) {
    this.store = store;
  }

  measure(text: string): BudgetUsage {
    requireText(text);
    if (LONE_SURROGATE_RE.test(text)) {
      throw new Error("text must be valid UTF-8 without lone surrogates");
    }
    const config = this.store.readConfig();
    const lines = countLines(text);
    const bytes = Buffer.byteLength(text, "utf8");
    const withinLines = lines <= config.max_context_lines;
    const withinBytes = bytes <= config.max_context_bytes;
    return Object.freeze({
      lines,
      bytes,
      estimated_tokens: estimateTokens(text),
      within_lines: withinLines,
      within_bytes: withinBytes,
      within_budget: withinLines && withinBytes,
    });
  }

  validate(text: string): void {
    const usage = this.measure(text);
    if (usage.within_budget) {
      return;
    }
    const config = this.store.readConfig();
    const reasons: string[] = [];
    if (!usage.within_lines) {
      reasons.push(`lines ${usage.lines} > max_context_lines ${config.max_context_lines}`);
    }
    if (!usage.within_bytes) {
      reasons.push(`bytes ${usage.bytes} > max_context_bytes ${config.max_context_bytes}`);
    }
    throw new BudgetExceededError(usage, `MEMORY.md over budget: ${reasons.join("; ")}`);
  }

  load(strict = true): string {
    if (typeof strict !== "boolean") {
      throw new Error(`strict must be a bool, got ${typeName(strict)}`);
    }
    const filePath = this.store.memoryPath;
    const buffer = readFileSync(filePath);
    let text: string;
    try {
      text = UTF8_DECODER.decode(buffer);
    } catch (err) {
      throw new Error(
        `MEMORY.md at ${filePath} is not valid UTF-8: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    if (strict) {
      this.validate(text);
    }
    return text;
  }

  write(text: string): void {
    this.validate(text);
    atomicWriteText(this.store.memoryPath, text);
  }

  static extractLinks(text: string): string[] {
    return extractLinks(text);
  }

  extractLinks(text: string): string[] {
    return extractLinks(text);
  }

  brokenLinks(text?: string | null): string[] {
    const content = text == null ? this.load(false) : text;
    const wikiDir = this.store.wikiDir;
    const missing = new Set<string>();
    for (const target of extractLinks(content)) {
      if (!isValidSlug(target) || !isFile(path.join(wikiDir, `${target}.md`))) {
        missing.add(target);
      }
    }
    return Array.from(missing).sort(compareCodePoints);
  }
}
