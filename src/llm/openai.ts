import { pyStrip } from "../frontmatter.js";
import {
  SYSTEM_PROMPT,
  DreamerError,
  type Dreamer,
  buildStagePrompt,
  errorMessage,
  extractJson,
  isPlainObject,
  isTimeoutError,
  redactSecret,
  requireStageAndPayload,
  resolveTimeoutSeconds,
  timeoutToMs,
  typeName,
} from "./base.js";

export const DEFAULT_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_OPENAI_TIMEOUT_SECONDS = 60;

export interface OpenAICompatibleDreamerOptions {
  model?: string | null;
  baseUrl?: string | null;
  base_url?: string | null;
  apiKey?: string | null;
  api_key?: string | null;
  /** Timeout in seconds (default 60). */
  timeout?: number;
  /** Timeout in milliseconds; takes precedence over `timeout` when provided. */
  timeoutMs?: number;
}

function resolveSetting(value: unknown, envName: string): string | undefined {
  const candidate = value === undefined || value === null ? process.env[envName] : value;
  if (candidate === undefined || candidate === null) {
    return undefined;
  }
  if (typeof candidate !== "string") {
    throw new Error(`${envName} must be a string, got ${typeName(candidate)}`);
  }
  const stripped = pyStrip(candidate);
  return stripped || undefined;
}

function extractMessageContent(envelope: unknown, apiKey: string | undefined): string {
  if (!isPlainObject(envelope)) {
    throw new DreamerError("OpenAI-compatible response must be a JSON object");
  }
  const choices = envelope.choices;
  if (!Array.isArray(choices) || choices.length === 0 || !isPlainObject(choices[0])) {
    const error = envelope.error;
    if (isPlainObject(error) && typeof error.message === "string") {
      throw new DreamerError(
        `OpenAI-compatible API error: ${redactSecret(error.message, apiKey)}`,
      );
    }
    throw new DreamerError("OpenAI-compatible response missing choices[0].message.content");
  }
  const choice = choices[0];
  const message = choice.message;
  const content = isPlainObject(message) ? message.content : choice.text;
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (isPlainObject(part) && typeof part.text === "string") {
        parts.push(part.text);
      }
    }
    if (parts.length > 0) {
      return parts.join("");
    }
  }
  throw new DreamerError("OpenAI-compatible response missing choices[0].message.content");
}

export class OpenAICompatibleDreamer implements Dreamer {
  readonly model: string | undefined;
  readonly baseUrl: string;
  readonly apiKey: string | undefined;
  readonly timeout: number;

  constructor(options: OpenAICompatibleDreamerOptions = {}) {
    if (!isPlainObject(options)) {
      throw new Error(`options must be a dict, got ${typeName(options)}`);
    }
    this.model = resolveSetting(options.model, "MEM_LLM_MODEL");
    const resolvedUrl =
      resolveSetting(options.baseUrl ?? options.base_url, "OPENAI_BASE_URL") ?? DEFAULT_BASE_URL;
    this.baseUrl = resolvedUrl.replace(/\/+$/, "");
    this.apiKey = resolveSetting(options.apiKey ?? options.api_key, "OPENAI_API_KEY");
    this.timeout = resolveTimeoutSeconds(
      options.timeout,
      options.timeoutMs,
      DEFAULT_OPENAI_TIMEOUT_SECONDS,
    );
  }

  private wrapTransportError(err: unknown, signal: AbortSignal): DreamerError {
    if (err instanceof DreamerError) {
      return err;
    }
    if (isTimeoutError(err) || isTimeoutError(signal.reason)) {
      return new DreamerError(
        `OpenAI-compatible request timed out after ${this.timeout}s`,
        { cause: err },
      );
    }
    const detail = redactSecret(errorMessage(err), this.apiKey);
    return new DreamerError(`OpenAI-compatible request failed: ${detail}`, { cause: err });
  }

  async completeJson(
    stage: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    requireStageAndPayload(stage, payload);
    if (!this.apiKey) {
      throw new DreamerError("Missing API key: pass apiKey or set OPENAI_API_KEY");
    }
    if (!this.model) {
      throw new DreamerError("Missing model: pass model or set MEM_LLM_MODEL");
    }

    const body = {
      model: this.model,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: buildStagePrompt(stage, payload) },
      ],
      temperature: 0,
    };

    const signal = AbortSignal.timeout(timeoutToMs(this.timeout));
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      throw this.wrapTransportError(err, signal);
    }

    let raw: string;
    try {
      raw = await response.text();
    } catch (err) {
      throw this.wrapTransportError(err, signal);
    }

    if (response.ok === false || response.status >= 400) {
      const detail = redactSecret(Array.from(raw).slice(0, 500).join(""), this.apiKey);
      throw new DreamerError(`OpenAI-compatible HTTP ${response.status}: ${detail}`);
    }

    let envelope: unknown;
    try {
      envelope = JSON.parse(raw);
    } catch (err) {
      throw new DreamerError(
        `OpenAI-compatible response was not valid JSON: ${redactSecret(errorMessage(err), this.apiKey)}`,
        { cause: err },
      );
    }
    const content = extractMessageContent(envelope, this.apiKey);
    try {
      return extractJson(content);
    } catch (err) {
      if (err instanceof DreamerError) {
        throw new DreamerError(redactSecret(err.message, this.apiKey), { cause: err });
      }
      throw err;
    }
  }
}
