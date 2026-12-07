import childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { pyStrip } from "../frontmatter.js";
import {
  DreamerError,
  type Dreamer,
  buildStagePrompt,
  describeValue,
  errorMessage,
  extractJson,
  isPlainObject,
  isTimeoutError,
  requireStageAndPayload,
  resolveTimeoutSeconds,
  timeoutToMs,
  typeName,
} from "./base.js";
import { OpenAICompatibleDreamer, type OpenAICompatibleDreamerOptions } from "./openai.js";
import { ScriptedDreamer, type ScriptedDreamerOptions, type StageHandlerMap } from "./scripted.js";

export const DEFAULT_COMMAND = "kimi";
export const DEFAULT_CLI_TIMEOUT_SECONDS = 300;
const DEFAULT_MAX_ARG_BYTES = 65536;
const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024;

const PROVIDER_DEFAULT_COMMANDS: Record<"kimi" | "claude", readonly string[]> = {
  kimi: ["kimi", "--agent", "explore"],
  claude: ["claude", "--permission-mode", "plan", "--disallowedTools", "Edit,Write,NotebookEdit"],
};

export interface CLIDreamerOptions {
  command?: readonly string[] | null;
  /** Timeout in seconds (default 300). */
  timeout?: number;
  /** Timeout in milliseconds; takes precedence over `timeout` when provided. */
  timeoutMs?: number;
  /** Maximum UTF-8 prompt byte length passed via `-p` before spilling to a temp file (default 65536). */
  maxArgBytes?: number;
  /** Pass the prompt via stdin (`-p -`) instead of argv (default false). */
  stdinMode?: boolean;
}

export type DreamerProvider = "scripted" | "openai" | "kimi" | "claude";

export type CreateDreamerOptions =
  | ScriptedDreamerOptions
  | StageHandlerMap
  | OpenAICompatibleDreamerOptions
  | CLIDreamerOptions;

function toUtf8(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (Buffer.isBuffer(value)) {
    return value.toString("utf8");
  }
  return "";
}

function buildTempFilePrompt(stage: string, promptPath: string): string {
  return (
    `Dreaming stage: ${stage}. ` +
    `Read the full stage prompt and JSON payload from ${JSON.stringify(promptPath)}. ` +
    "Follow its instructions and return ONLY a single valid JSON object for this stage " +
    "(raw JSON or a ```json fenced block; no commentary)."
  );
}

export class CLIDreamer implements Dreamer {
  readonly command: string[];
  readonly timeout: number;
  readonly maxArgBytes: number;
  readonly stdinMode: boolean;

  constructor(commandOrOptions?: readonly string[] | CLIDreamerOptions | null) {
    let command: unknown;
    let timeout: unknown;
    let timeoutMs: unknown;
    let maxArgBytes: unknown;
    let stdinMode: unknown;
    if (commandOrOptions == null) {
      command = undefined;
    } else if (Array.isArray(commandOrOptions)) {
      command = commandOrOptions;
    } else if (isPlainObject(commandOrOptions)) {
      command = commandOrOptions.command;
      timeout = commandOrOptions.timeout;
      timeoutMs = commandOrOptions.timeoutMs;
      maxArgBytes = commandOrOptions.maxArgBytes;
      stdinMode = commandOrOptions.stdinMode;
    } else {
      throw new Error(
        `command must be a non-empty list of argument strings or an options dict, got ${typeName(commandOrOptions)}`,
      );
    }

    const resolved: unknown =
      command === undefined || command === null ? [DEFAULT_COMMAND] : command;
    if (!Array.isArray(resolved) || resolved.length === 0) {
      throw new Error("command must be a non-empty list of argument strings");
    }
    for (const part of resolved) {
      if (typeof part !== "string" || !pyStrip(part)) {
        throw new Error(
          `command arguments must be non-empty strings, got ${typeof part === "string" ? JSON.stringify(part) : typeName(part)}`,
        );
      }
    }
    this.command = [...(resolved as string[])];
    this.timeout = resolveTimeoutSeconds(timeout, timeoutMs, DEFAULT_CLI_TIMEOUT_SECONDS);

    if (maxArgBytes === undefined || maxArgBytes === null) {
      this.maxArgBytes = DEFAULT_MAX_ARG_BYTES;
    } else if (
      typeof maxArgBytes !== "number" ||
      !Number.isSafeInteger(maxArgBytes) ||
      maxArgBytes <= 0
    ) {
      throw new Error(
        `maxArgBytes must be a positive safe integer, got ${describeValue(maxArgBytes)}`,
      );
    } else {
      this.maxArgBytes = maxArgBytes;
    }

    if (stdinMode === undefined || stdinMode === null) {
      this.stdinMode = false;
    } else if (typeof stdinMode !== "boolean") {
      throw new Error(`stdinMode must be a boolean, got ${describeValue(stdinMode)}`);
    } else {
      this.stdinMode = stdinMode;
    }
  }

  private wrapSpawnError(err: unknown): DreamerError {
    const executable = this.command[0];
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      return new DreamerError(`CLI executable not found: ${JSON.stringify(executable)}`, {
        cause: err,
      });
    }
    if (
      code === "ETIMEDOUT" ||
      code === "ABORT_ERR" ||
      (typeof code !== "string" && isTimeoutError(err))
    ) {
      return new DreamerError(
        `CLI ${JSON.stringify(executable)} timed out after ${this.timeout}s`,
        { cause: err },
      );
    }
    return new DreamerError(
      `Failed to execute CLI ${JSON.stringify(executable)}: ${errorMessage(err)}`,
      { cause: err },
    );
  }

  async completeJson(
    stage: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    requireStageAndPayload(stage, payload);
    const prompt = buildStagePrompt(stage, payload);
    const [executable, ...baseArgs] = this.command;

    let tempDir: string | undefined;
    try {
      let args: string[];
      let input: string | undefined;
      let stdio: Array<"ignore" | "pipe"> = ["ignore", "pipe", "pipe"];
      if (this.stdinMode) {
        args = [...baseArgs, "-p", "-"];
        input = prompt;
        stdio = ["pipe", "pipe", "pipe"];
      } else if (Buffer.byteLength(prompt, "utf8") > this.maxArgBytes) {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mem-dream-prompt-"));
        const promptPath = path.join(tempDir, "prompt.md");
        fs.writeFileSync(promptPath, prompt, "utf8");
        args = [...baseArgs, "-p", buildTempFilePrompt(stage, promptPath)];
      } else {
        args = [...baseArgs, "-p", prompt];
      }

      let completed: childProcess.SpawnSyncReturns<string>;
      try {
        completed = childProcess.spawnSync(executable, args, {
          encoding: "utf8",
          stdio,
          ...(input !== undefined ? { input } : {}),
          timeout: timeoutToMs(this.timeout),
          shell: false,
          maxBuffer: DEFAULT_MAX_BUFFER,
        });
      } catch (err) {
        throw this.wrapSpawnError(err);
      }

      if (completed.error) {
        throw this.wrapSpawnError(completed.error);
      }

      const stdout = toUtf8(completed.stdout);
      const stderr = toUtf8(completed.stderr);
      if (completed.status !== 0) {
        const detail = pyStrip(stderr || stdout);
        const codeLabel =
          completed.status === null
            ? `null${completed.signal ? ` (signal ${completed.signal})` : ""}`
            : String(completed.status);
        throw new DreamerError(
          `CLI ${JSON.stringify(executable)} exited with code ${codeLabel}: ${Array.from(detail).slice(0, 500).join("")}`,
        );
      }

      try {
        return extractJson(stdout);
      } catch (err) {
        if (err instanceof DreamerError) {
          throw new DreamerError(
            `CLI ${JSON.stringify(executable)} returned invalid JSON: ${err.message}`,
            { cause: err },
          );
        }
        throw err;
      }
    } finally {
      if (tempDir !== undefined) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }
  }
}

export function createDreamer(
  provider: string,
  options?: CreateDreamerOptions | Record<string, unknown> | null,
): Dreamer {
  if (typeof provider !== "string") {
    throw new Error(`provider must be a string, got ${typeName(provider)}`);
  }
  if (options !== undefined && options !== null && !isPlainObject(options)) {
    throw new Error(`options must be a dict, got ${typeName(options)}`);
  }
  const opts = (options ?? {}) as Record<string, unknown>;
  const name = pyStrip(provider).toLowerCase();
  if (name === "scripted") {
    return new ScriptedDreamer(opts);
  }
  if (name === "openai") {
    return new OpenAICompatibleDreamer(opts);
  }
  if (name === "kimi" || name === "claude") {
    const command =
      (opts.command as CLIDreamerOptions["command"]) ?? PROVIDER_DEFAULT_COMMANDS[name];
    return new CLIDreamer({ ...opts, command });
  }
  throw new Error(
    `Unknown dreamer provider ${JSON.stringify(provider)}; expected 'scripted', 'openai', 'kimi', or 'claude'`,
  );
}
