#!/usr/bin/env node

import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { SessionCapture } from "./capture.js";
import { PROMPT_PROFILES } from "./config.js";
import { ContextManager, type BudgetUsage } from "./context.js";
import { listDreamRuns, rollbackDream, runDream } from "./dream.js";
import { pyStrip } from "./frontmatter.js";
import { createDreamer } from "./llm/index.js";
import {
  EVENT_KINDS,
  NOTE_STATUSES,
  ROLES,
  type DreamRun,
  type NoteStatus,
} from "./models.js";
import { NoteStore } from "./notes.js";
import { getPromptProfile } from "./prompts.js";
import { SearchEngine } from "./search.js";
import { MemStore, SCHEMA_VERSION } from "./store.js";
import { TranscriptStore, type TranscriptStats } from "./transcripts.js";
import { WikiStore, type BloatCheck, type WikiLink } from "./wiki.js";

export const DREAM_PROVIDERS = ["scripted", "openai", "kimi", "claude"] as const;
export const DEMO_SCENARIOS = ["all", "mt-moon", "continual-learning"] as const;

const COMMANDS = [
  "init",
  "log",
  "note",
  "context",
  "search",
  "dream",
  "rollback",
  "status",
  "prompt",
  "demo",
  "serve",
  "mcp",
] as const;

type CommandName = (typeof COMMANDS)[number];
type OptionType = "string" | "int" | "boolean" | "list";

interface OptionSpec {
  flag: string;
  key: string;
  type: OptionType;
  required?: boolean;
  defaultValue?: string | number | boolean;
  choices?: readonly string[];
  metavar?: string;
  summary?: string;
}

interface CommandSpec {
  name: CommandName | "note add" | "note list";
  summary: string;
  positional?: { name: string; summary: string };
  options: readonly OptionSpec[];
  subcommands?: readonly ("add" | "list")[];
}

interface MemorySummary extends BudgetUsage {
  max_context_lines: number;
  max_context_bytes: number;
}

export interface StoreStatus extends Record<string, unknown> {
  root: string;
  mem_dir: string;
  schema_version: number;
  counts: {
    transcripts: number;
    sessions: number;
    notes: number;
    wiki: number;
    runs: number;
  };
  transcripts: TranscriptStats;
  notes_by_status: Record<string, number>;
  memory: MemorySummary;
  broken_links: string[];
  dangling_links: WikiLink[];
  bloat_check: BloatCheck;
  borges_warning: boolean;
  last_dream_run: DreamRun | null;
}

interface ParsedInvocation {
  command: CommandName;
  noteCommand?: "add" | "list";
  root?: string;
  json: boolean;
  positionals: string[];
  values: Record<string, unknown>;
}

class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

const ROOT_OPTION: OptionSpec = {
  flag: "--root",
  key: "root",
  type: "string",
  metavar: "PATH",
  summary: "Project root containing .mem/ (default: current working directory)",
};

const JSON_OPTION: OptionSpec = {
  flag: "--json",
  key: "json",
  type: "boolean",
  summary: "Output machine-readable JSON",
};

const COMMAND_SPECS: Readonly<Record<CommandName, CommandSpec>> = {
  init: {
    name: "init",
    summary: "Initialize the .mem/ store",
    options: [],
  },
  log: {
    name: "log",
    summary: "Append a transcript event",
    positional: { name: "session_id", summary: "Session identifier" },
    options: [
      { flag: "--role", key: "role", type: "string", required: true, choices: [...ROLES].sort(), metavar: "ROLE" },
      { flag: "--kind", key: "kind", type: "string", required: true, choices: [...EVENT_KINDS].sort(), metavar: "KIND" },
      { flag: "--content", key: "content", type: "string", required: true, metavar: "TEXT", summary: "Event content text" },
      { flag: "--metadata", key: "metadata", type: "string", metavar: "JSON", summary: "JSON object metadata" },
    ],
  },
  note: {
    name: "note",
    summary: "Create or list memory notes",
    options: [],
    subcommands: ["add", "list"],
  },
  context: {
    name: "context",
    summary: "Print bounded MEMORY.md and budget summary",
    options: [],
  },
  search: {
    name: "search",
    summary: "Hybrid BM25 + wiki search",
    positional: { name: "query", summary: "Search query" },
    options: [
      { flag: "--limit", key: "limit", type: "int", defaultValue: 10, metavar: "N", summary: "Maximum results" },
      { flag: "--max-tokens", key: "maxTokens", type: "int", defaultValue: 2000, metavar: "N", summary: "Snippet token budget" },
      { flag: "--include-transcripts", key: "includeTranscripts", type: "boolean", summary: "Include raw transcript events" },
      { flag: "--include-stale", key: "includeStale", type: "boolean", summary: "Include archived stale notes" },
      { flag: "--no-expand", key: "noExpand", type: "boolean", summary: "Disable 1-hop wiki link expansion" },
    ],
  },
  dream: {
    name: "dream",
    summary: "Run offline Dreaming pipeline",
    options: [
      { flag: "--provider", key: "provider", type: "string", defaultValue: "scripted", choices: DREAM_PROVIDERS, metavar: "NAME", summary: "Dreamer backend (default: scripted)" },
    ],
  },
  rollback: {
    name: "rollback",
    summary: "Restore a pre-dream snapshot",
    positional: { name: "run_id", summary: "Dream run ID to roll back" },
    options: [],
  },
  status: {
    name: "status",
    summary: "Show store counts, budget, links, and last run",
    options: [],
  },
  prompt: {
    name: "prompt",
    summary: "Print an online prompt profile",
    options: [
      { flag: "--profile", key: "profile", type: "string", choices: [...PROMPT_PROFILES].sort(), metavar: "PROFILE", summary: "Prompt profile (default: store config prompt_profile)" },
    ],
  },
  demo: {
    name: "demo",
    summary: "Run E2E demo scenarios",
    options: [
      { flag: "--scenario", key: "scenario", type: "string", defaultValue: "all", choices: DEMO_SCENARIOS, metavar: "NAME", summary: "Demo scenario to run (default: all)" },
    ],
  },
  serve: {
    name: "serve",
    summary: "Serve the local read-only web dashboard",
    options: [
      { flag: "--host", key: "host", type: "string", defaultValue: "127.0.0.1", metavar: "HOST", summary: "Bind host (default: 127.0.0.1)" },
      { flag: "--port", key: "port", type: "int", defaultValue: 8765, metavar: "PORT", summary: "Bind port (default: 8765, 0 for ephemeral)" },
    ],
  },
  mcp: {
    name: "mcp",
    summary: "Run the MCP stdio JSON-RPC server",
    options: [
      {
        flag: "--provider",
        key: "provider",
        type: "string",
        defaultValue: "scripted",
        choices: DREAM_PROVIDERS,
        metavar: "NAME",
        summary: "Default Dreamer backend for mem_dream (default: scripted)",
      },
    ],
  },
};

const NOTE_SPECS: Readonly<Record<"add" | "list", CommandSpec>> = {
  add: {
    name: "note add",
    summary: "Add a memory note",
    options: [
      { flag: "--session", key: "session", type: "string", required: true, metavar: "SESSION_ID", summary: "Session identifier" },
      { flag: "--body", key: "body", type: "string", required: true, metavar: "MARKDOWN", summary: "Markdown note body" },
      { flag: "--status", key: "status", type: "string", defaultValue: "unverified", choices: NOTE_STATUSES, metavar: "STATUS" },
      { flag: "--tags", key: "tags", type: "list", metavar: "A,B", summary: "Comma-separated tags (repeatable)" },
      { flag: "--source", key: "source", type: "list", metavar: "REFS", summary: "Comma-separated transcript refs (repeatable)" },
    ],
  },
  list: {
    name: "note list",
    summary: "List memory notes",
    options: [
      { flag: "--status", key: "status", type: "string", choices: NOTE_STATUSES, metavar: "STATUS" },
    ],
  },
};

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

function printJson(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(sortKeysDeep(payload), null, 2)}\n`);
}

function printLine(text: string): void {
  process.stdout.write(`${text}\n`);
}

function quoteChoices(choices: readonly string[]): string {
  return choices.map((choice) => `'${choice}'`).join(", ");
}

function formatOptionUsage(spec: OptionSpec): string {
  if (spec.type === "boolean") {
    return spec.flag;
  }
  return `${spec.flag} ${spec.metavar ?? spec.key.toUpperCase()}`;
}

function activeSpec(command: CommandName, noteCommand?: "add" | "list"): CommandSpec {
  if (command === "note" && noteCommand !== undefined) {
    return NOTE_SPECS[noteCommand];
  }
  return COMMAND_SPECS[command];
}

function commandOptions(spec: CommandSpec): OptionSpec[] {
  if (spec.name === "serve") {
    return [ROOT_OPTION, ...spec.options];
  }
  return [ROOT_OPTION, JSON_OPTION, ...spec.options];
}

function findOption(spec: CommandSpec, flag: string): OptionSpec | undefined {
  return commandOptions(spec).find((option) => option.flag === flag);
}

function coerceOptionValue(spec: OptionSpec, raw: string): string | number {
  if (spec.type === "int") {
    if (!/^[+-]?\d+$/.test(raw)) {
      throw new CliUsageError(`argument ${spec.flag}: invalid int value: '${raw}'`);
    }
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed)) {
      throw new CliUsageError(`argument ${spec.flag}: invalid int value: '${raw}'`);
    }
    return parsed;
  }
  if (spec.choices !== undefined && !spec.choices.includes(raw)) {
    throw new CliUsageError(
      `argument ${spec.flag}: invalid choice: '${raw}' (choose from ${quoteChoices(spec.choices)})`,
    );
  }
  return raw;
}

function applyDefaults(spec: CommandSpec, values: Record<string, unknown>): void {
  for (const option of commandOptions(spec)) {
    if (option.defaultValue !== undefined && values[option.key] === undefined) {
      values[option.key] = option.defaultValue;
    }
    if (option.type === "boolean" && values[option.key] === undefined) {
      values[option.key] = false;
    }
  }
}

function missingRequired(spec: CommandSpec, values: Record<string, unknown>): string[] {
  return commandOptions(spec)
    .filter((option) => option.required === true && values[option.key] === undefined)
    .map((option) => option.flag);
}

type HelpTopic = CommandName | "note add" | "note list" | null;

function parseInvocation(
  argv: readonly string[],
): ParsedInvocation | { help: HelpTopic; helpRequested: boolean } {
  let command: CommandName | undefined;
  let noteCommand: "add" | "list" | undefined;
  let root: string | undefined;
  let json = false;
  let help = false;
  let endOfOptions = false;
  const positionals: string[] = [];
  const values: Record<string, unknown> = {};

  const requireValue = (flag: string, inline: string | undefined, index: number): [string, number] => {
    if (inline !== undefined) {
      return [inline, index];
    }
    const next = argv[index + 1];
    if (next === undefined) {
      throw new CliUsageError(`argument ${flag}: expected one argument`);
    }
    return [next, index + 1];
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!endOfOptions && token === "--") {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && (token === "-h" || token === "--help")) {
      help = true;
      continue;
    }
    if (!endOfOptions && token === "--json") {
      if (command === "serve") {
        throw new CliUsageError("unrecognized arguments: --json");
      }
      json = true;
      continue;
    }
    if (!endOfOptions && (token === "--root" || token.startsWith("--root="))) {
      const inline = token.startsWith("--root=") ? token.slice("--root=".length) : undefined;
      const [value, nextIndex] = requireValue("--root", inline, i);
      root = value;
      i = nextIndex;
      continue;
    }

    if (command === undefined) {
      if (token.startsWith("-")) {
        throw new CliUsageError(`unrecognized arguments: ${token}`);
      }
      if (!(COMMANDS as readonly string[]).includes(token)) {
        throw new CliUsageError(
          `argument command: invalid choice: '${token}' (choose from ${quoteChoices(COMMANDS)})`,
        );
      }
      command = token as CommandName;
      continue;
    }

    if (command === "note" && noteCommand === undefined) {
      if (token === "add" || token === "list") {
        noteCommand = token;
        continue;
      }
      if (token.startsWith("-")) {
        throw new CliUsageError(`unrecognized arguments: ${token}`);
      }
      throw new CliUsageError(
        `argument note_command: invalid choice: '${token}' (choose from 'add', 'list')`,
      );
    }

    const spec = activeSpec(command, noteCommand);
    if (!endOfOptions && token.startsWith("--")) {
      const eqIndex = token.indexOf("=");
      const flag = eqIndex === -1 ? token : token.slice(0, eqIndex);
      const inline = eqIndex === -1 ? undefined : token.slice(eqIndex + 1);
      const option = findOption(spec, flag);
      if (option === undefined) {
        throw new CliUsageError(`unrecognized arguments: ${token}`);
      }
      if (option.type === "boolean") {
        if (inline !== undefined) {
          throw new CliUsageError(`argument ${flag}: ignored explicit argument '${inline}'`);
        }
        values[option.key] = true;
        continue;
      }
      const [raw, nextIndex] = requireValue(flag, inline, i);
      i = nextIndex;
      const coerced = coerceOptionValue(option, raw);
      if (option.type === "list") {
        const existing = (values[option.key] as string[] | undefined) ?? [];
        values[option.key] = [...existing, coerced as string];
      } else {
        values[option.key] = coerced;
      }
      continue;
    }

    positionals.push(token);
  }

  if (help) {
    const topic = command === "note" && noteCommand !== undefined ? (`note ${noteCommand}` as const) : (command ?? null);
    return { help: topic, helpRequested: true };
  }
  if (command === undefined) {
    return { help: null, helpRequested: false };
  }
  if (command === "note" && noteCommand === undefined) {
    throw new CliUsageError("the following arguments are required: note_command");
  }

  const spec = activeSpec(command, noteCommand);
  applyDefaults(spec, values);
  const expectedPositionals = spec.positional === undefined ? 0 : 1;
  if (positionals.length < expectedPositionals && spec.positional !== undefined) {
    throw new CliUsageError(`the following arguments are required: ${spec.positional.name}`);
  }
  if (positionals.length > expectedPositionals) {
    throw new CliUsageError(`unrecognized arguments: ${positionals.slice(expectedPositionals).join(" ")}`);
  }
  const missing = missingRequired(spec, values);
  if (missing.length > 0) {
    throw new CliUsageError(`the following arguments are required: ${missing.join(", ")}`);
  }

  return {
    command,
    ...(noteCommand !== undefined ? { noteCommand } : {}),
    ...(root !== undefined ? { root } : {}),
    json,
    positionals,
    values,
  };
}

function formatOptionHelp(option: OptionSpec): string {
  const usage = formatOptionUsage(option);
  const suffix = option.summary === undefined ? "" : `  ${option.summary}`;
  return `  ${usage.padEnd(26)}${suffix}`.trimEnd();
}

function renderCommandHelp(spec: CommandSpec): string {
  const lines = [`usage: mem ${spec.name} [options]`, "", spec.summary, ""];
  if (spec.positional !== undefined) {
    lines.push("positional arguments:", `  ${spec.positional.name.padEnd(26)}${spec.positional.summary}`, "");
  }
  if (spec.subcommands !== undefined) {
    lines.push("subcommands:", ...spec.subcommands.map((sub) => `  ${sub.padEnd(26)}${NOTE_SPECS[sub].summary}`), "");
  }
  lines.push("options:", "  -h, --help                Show this help message and exit");
  for (const option of commandOptions(spec)) {
    lines.push(formatOptionHelp(option));
  }
  return `${lines.join("\n")}\n`;
}

export function buildHelp(topic?: HelpTopic): string {
  if (topic === undefined || topic === null) {
    const lines = [
      "usage: mem [--root PATH] [--json] <command> [options]",
      "",
      "Local-first 4-layer agent memory store and offline Dreaming engine",
      "",
      "commands:",
      ...COMMANDS.map((name) => `  ${name.padEnd(26)}${COMMAND_SPECS[name].summary}`),
      "",
      "options:",
      "  -h, --help                Show this help message and exit",
      formatOptionHelp(ROOT_OPTION),
      formatOptionHelp(JSON_OPTION),
      "",
      "Run 'mem <command> --help' for command-specific options.",
    ];
    return `${lines.join("\n")}\n`;
  }
  if (topic === "note add") {
    return renderCommandHelp(NOTE_SPECS.add);
  }
  if (topic === "note list") {
    return renderCommandHelp(NOTE_SPECS.list);
  }
  return renderCommandHelp(COMMAND_SPECS[topic]);
}

function parseMetadata(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) {
    return {};
  }
  const text = String(raw);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new Error(`--metadata must be valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("--metadata must be a JSON object with string keys");
  }
  return value as Record<string, unknown>;
}

function parseCsv(values: unknown): string[] {
  const raws = Array.isArray(values) ? values : [];
  const items: string[] = [];
  for (const raw of raws) {
    for (const part of String(raw).split(",")) {
      const cleaned = pyStrip(part);
      if (cleaned && !items.includes(cleaned)) {
        items.push(cleaned);
      }
    }
  }
  return items;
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

function budgetLine(memory: MemorySummary): string {
  return (
    `${memory.lines}/${memory.max_context_lines} lines, ` +
    `${memory.bytes}/${memory.max_context_bytes} bytes, ` +
    `~${memory.estimated_tokens} tokens`
  );
}

function stageNumber(stage: Record<string, unknown>, key: string): number {
  const value = stage[key];
  return typeof value === "number" ? value : 0;
}

function stageListLength(stage: Record<string, unknown>, key: string): number {
  const value = stage[key];
  return Array.isArray(value) ? value.length : 0;
}

function formatRunSummary(run: DreamRun): string {
  const lines = [
    `Dream run ${run.run_id}: ${run.status}`,
    `  Snapshot: ${run.snapshot_id || "-"}`,
  ];
  for (const stage of run.stages) {
    const name = typeof stage.name === "string" ? stage.name : "unknown";
    let detail = "";
    if (name === "audit") {
      detail = `checked=${stageNumber(stage, "checked")} corrected=${stageNumber(stage, "corrected")}`;
    } else if (name === "consolidate") {
      detail =
        `pages_upserted=${stageNumber(stage, "pages_upserted")} ` +
        `notes_archived=${stageNumber(stage, "notes_archived")} ` +
        `links_repaired=${stageNumber(stage, "links_repaired")}`;
    } else if (name === "curate") {
      detail =
        `candidates=${stageNumber(stage, "candidates")} ` +
        `promoted=${stageListLength(stage, "promoted")} ` +
        `demoted=${stageListLength(stage, "demoted")}`;
    }
    lines.push(`  Stage ${name}: ${detail}`);
  }
  const counts = run.counts;
  lines.push(
    `  Counts: notes=${counts.notes ?? 0} ` +
      `(active=${counts.notes_active ?? 0}, corrected=${counts.notes_corrected ?? 0}), ` +
      `wiki=${counts.wiki_pages ?? 0}`,
  );
  lines.push(`  MEMORY.md: ${counts.memory_lines ?? 0} lines, ${counts.memory_bytes ?? 0} bytes`);
  if (run.bloat_check.borges_warning) {
    const ratio = typeof run.bloat_check.ratio === "number" ? run.bloat_check.ratio : 0;
    lines.push(`  WARNING: Borges bloat detected (ratio=${ratio.toFixed(3)})`);
  }
  if (run.status === "completed") {
    lines.push(`  Rollback: mem rollback ${run.run_id}`);
  }
  return lines.join("\n");
}

export function collectStatus(store: MemStore): StoreStatus {
  const transcriptStats = new TranscriptStore(store).stats();
  const notes = new NoteStore(store).list();
  const wiki = new WikiStore(store);
  const pages = wiki.list();
  const runs = listDreamRuns(store);
  const context = new ContextManager(store);
  const rawMemory = context.load(false);
  const memory = memorySummary(store, rawMemory);
  const bloat = wiki.bloatCheck();
  const notesByStatus: Record<string, number> = {};
  for (const status of [...NOTE_STATUSES].sort(compareCodePoints)) {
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
    memory,
    broken_links: context.brokenLinks(rawMemory),
    dangling_links: wiki.danglingLinks(),
    bloat_check: bloat,
    borges_warning: Boolean(bloat.borges_warning),
    last_dream_run: runs.length > 0 ? runs[runs.length - 1] : null,
  };
}

function summarizeDemoValue(value: unknown, indent = 2): string[] {
  const prefix = " ".repeat(indent);
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const lines: string[] = [];
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === "object" && item !== null) {
        lines.push(`${prefix}${key}:`);
        lines.push(...summarizeDemoValue(item, indent + 2));
      } else {
        lines.push(`${prefix}${key}: ${String(item)}`);
      }
    }
    return lines;
  }
  if (Array.isArray(value)) {
    const lines: string[] = [];
    for (const item of value.slice(0, 20)) {
      if (typeof item === "object" && item !== null) {
        lines.push(...summarizeDemoValue(item, indent));
      } else {
        lines.push(`${prefix}- ${String(item)}`);
      }
    }
    if (value.length > 20) {
      lines.push(`${prefix}… (${value.length} items total)`);
    }
    return lines;
  }
  return [`${prefix}${String(value)}`];
}

async function dispatch(invocation: ParsedInvocation, store: MemStore): Promise<number> {
  const { command, json, values, positionals } = invocation;
  switch (command) {
    case "init": {
      const manifest: unknown = JSON.parse(readFileSync(store.manifestPath, "utf8"));
      const record = manifest as Record<string, unknown>;
      const payload = {
        root: store.root,
        mem_dir: store.memDir,
        schema_version: record.schema_version,
        created_at: record.created_at,
      };
      if (json) {
        printJson(payload);
      } else {
        printLine(`Initialized memory store at ${store.memDir} (schema v${SCHEMA_VERSION})`);
      }
      return 0;
    }

    case "log": {
      const metadata = parseMetadata(values.metadata);
      const event = new SessionCapture(store).recordEvent(
        positionals[0],
        String(values.role),
        String(values.kind),
        String(values.content),
        metadata,
      );
      if (json) {
        printJson(event);
      } else {
        printLine(`Logged ${event.session_id}:${event.id} (seq=${event.seq}, hash=${event.hash.slice(0, 12)}…)`);
      }
      return 0;
    }

    case "note": {
      const notes = new NoteStore(store);
      if (invocation.noteCommand === "add") {
        const note = notes.create({
          body: String(values.body),
          sessionId: String(values.session),
          sourceEvents: parseCsv(values.source),
          tags: parseCsv(values.tags),
          status: values.status as NoteStatus,
        });
        if (json) {
          printJson(note);
        } else {
          printLine(`Added note ${note.id} [${note.status}]`);
        }
        return 0;
      }
      const status = values.status as NoteStatus | undefined;
      const listed = notes.list(status ?? null);
      if (json) {
        printJson(listed);
        return 0;
      }
      if (listed.length === 0) {
        printLine("No notes found.");
        return 0;
      }
      for (const note of listed) {
        const firstLine = note.body.split("\n").map(pyStrip).find((line) => line.length > 0) ?? "";
        const tags = note.tags.join(",") || "-";
        printLine(`${note.id} [${note.status}] uses=${note.use_count} tags=${tags} — ${firstLine}`);
      }
      return 0;
    }

    case "context": {
      const context = new ContextManager(store);
      const raw = context.load(false);
      const memory = memorySummary(store, raw);
      if (json) {
        printJson({ memory_md: raw, budget: memory });
      }
      if (!memory.within_budget) {
        throw new Error(`MEMORY.md over budget (${budgetLine(memory)}); run 'mem dream'`);
      }
      if (!json) {
        process.stdout.write(raw);
        process.stderr.write(`MEMORY.md: ${budgetLine(memory)}\n`);
      }
      return 0;
    }

    case "search": {
      const results = new SearchEngine(store).query(positionals[0], {
        limit: Number(values.limit),
        includeTranscripts: Boolean(values.includeTranscripts),
        includeStale: Boolean(values.includeStale),
        expandWiki: !values.noExpand,
        maxTokens: Number(values.maxTokens),
      });
      if (json) {
        printJson(results);
        return 0;
      }
      if (results.length === 0) {
        printLine("No results.");
        return 0;
      }
      for (const result of results) {
        printLine(`${result.doc_id} [${result.layer}] score=${result.score.toFixed(4)} — ${result.title}`);
        printLine(`  ${result.snippet}`);
        if (result.source_events.length > 0) {
          printLine(`  sources: ${result.source_events.join(", ")}`);
        }
      }
      return 0;
    }

    case "dream": {
      const dreamer = createDreamer(String(values.provider));
      const run = await runDream(store, dreamer);
      if (json) {
        printJson(run);
      } else {
        printLine(formatRunSummary(run));
      }
      return 0;
    }

    case "rollback": {
      const run = await rollbackDream(store, positionals[0]);
      if (json) {
        printJson(run);
      } else {
        printLine(`Rolled back dream run ${run.run_id} (snapshot ${run.snapshot_id}, at ${run.rolled_back_at})`);
      }
      return 0;
    }

    case "status": {
      const status = collectStatus(store);
      if (json) {
        printJson(status);
        return 0;
      }
      const counts = status.counts;
      const byStatus = status.notes_by_status;
      printLine(`Store: ${status.mem_dir} (schema v${status.schema_version})`);
      printLine(`  Transcripts: ${counts.transcripts} events across ${counts.sessions} sessions`);
      printLine(
        `  Notes: ${counts.notes} ` +
          `(verified=${byStatus.verified}, unverified=${byStatus.unverified}, stale=${byStatus.stale})`,
      );
      printLine(`  Wiki: ${counts.wiki} pages`);
      printLine(`  Dream runs: ${counts.runs}`);
      const budgetFlag = status.memory.within_budget ? "ok" : "OVER BUDGET";
      printLine(`  MEMORY.md: ${budgetLine(status.memory)} [${budgetFlag}]`);
      printLine(
        `  Links: ${status.dangling_links.length} dangling wiki, ` +
          `${status.broken_links.length} broken in MEMORY.md`,
      );
      const warning = status.borges_warning ? "WARNING" : "ok";
      printLine(`  Borges check: ratio=${status.bloat_check.ratio.toFixed(3)} [${warning}]`);
      const last = status.last_dream_run;
      if (last === null) {
        printLine("  Last dream run: none");
      } else {
        printLine(`  Last dream run: ${last.run_id} [${last.status}] at ${last.finished_at ?? last.started_at}`);
      }
      return 0;
    }

    case "prompt": {
      const profile = values.profile === undefined ? store.readConfig().prompt_profile : String(values.profile);
      const prompt = getPromptProfile(profile);
      if (json) {
        printJson({ profile, prompt });
      } else {
        printLine(prompt);
      }
      return 0;
    }

    case "demo": {
      const { runDemo } = await import("./demo.js");
      const scenario = String(values.scenario) as (typeof DEMO_SCENARIOS)[number];
      const result = await runDemo(store.root, scenario);
      if (json) {
        printJson(result);
      } else {
        printLine(`Demo scenario: ${scenario}`);
        for (const line of summarizeDemoValue(result, 2)) {
          printLine(line);
        }
      }
      return 0;
    }

    case "serve": {
      const port = Number(values.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error(`--port must be between 0 and 65535, got ${values.port}`);
      }
      const { serve } = await import("./web.js");
      await serve(store, { host: String(values.host), port });
      return 0;
    }

    case "mcp": {
      const mcpSpecifier = "./mcp.js";
      const mcpModule = (await import(mcpSpecifier)) as {
        runMcpServer?: (
          store: MemStore,
          options?: { provider?: string },
        ) => Promise<number | void> | number | void;
      };
      if (typeof mcpModule.runMcpServer !== "function") {
        throw new Error("MCP server module ./mcp.js must export runMcpServer(store)");
      }
      const code = await mcpModule.runMcpServer(store, { provider: String(values.provider) });
      return typeof code === "number" ? code : 0;
    }
  }
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  let parsed: ParsedInvocation | { help: HelpTopic; helpRequested: boolean };
  try {
    parsed = parseInvocation(argv);
  } catch (err) {
    if (err instanceof CliUsageError) {
      process.stderr.write(`mem: error: ${err.message}\n`);
      return 2;
    }
    throw err;
  }

  if ("help" in parsed) {
    if (parsed.helpRequested) {
      process.stdout.write(buildHelp(parsed.help));
      return 0;
    }
    process.stderr.write(buildHelp(parsed.help));
    return 2;
  }

  try {
    const store = new MemStore(parsed.root ?? process.cwd());
    return await dispatch(parsed, store);
  } catch (err) {
    process.stderr.write(`mem: error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

function isInvokedAsScript(): boolean {
  const entry = process.argv[1];
  if (entry === undefined || entry === "") {
    return false;
  }
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(entry)).href;
  }
}

if (isInvokedAsScript()) {
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE") {
      process.exit(0);
    }
  });
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      process.stderr.write(`mem: error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    },
  );
}
