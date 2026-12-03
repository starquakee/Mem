import childProcess from "node:child_process";

import { pyStrip } from "../frontmatter.js";
import {
  DreamerError,
  type Dreamer,
  buildStagePrompt,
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
const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024;

export interface CLIDreamerOptions {
  command?: readonly string[] | null;
  /** Timeout in seconds (default 300). */
  timeout?: number;
  /** Timeout in milliseconds; takes precedence over `timeout` when provided. */
  timeoutMs?: number;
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

export class CLIDreamer implements Dreamer {
  readonly command: string[];
  readonly timeout: number;

  constructor(commandOrOptions?: readonly string[] | CLIDreamerOptions | null) {
    let command: unknown;
    let timeout: unknown;
    let timeoutMs: unknown;
    if (commandOrOptions == null) {
      command = undefined;
    } else if (Array.isArray(commandOrOptions)) {
      command = commandOrOptions;
    } else if (isPlainObject(commandOrOptions)) {
      command = commandOrOptions.command;
      timeout = commandOrOptions.timeout;
      timeoutMs = commandOrOptions.timeoutMs;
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
    const args = [...baseArgs, "-p", prompt];

    let completed: childProcess.SpawnSyncReturns<string>;
    try {
      completed = childProcess.spawnSync(executable, args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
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
    const command = (opts.command as CLIDreamerOptions["command"]) ?? [name];
    return new CLIDreamer({ ...opts, command });
  }
  throw new Error(
    `Unknown dreamer provider ${JSON.stringify(provider)}; expected 'scripted', 'openai', 'kimi', or 'claude'`,
  );
}
