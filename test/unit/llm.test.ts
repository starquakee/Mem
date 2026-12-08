import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import {
  CLIDreamer,
  DEFAULT_BASE_URL,
  DREAM_STAGES,
  DreamerError,
  type Dreamer,
  OpenAICompatibleDreamer,
  SYSTEM_PROMPT,
  ScriptedDreamer,
  type StageHandler,
  buildStagePrompt,
  createDreamer,
  extractJson,
} from "../../src/llm/index.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const ENV_VARS = ["MEM_LLM_MODEL", "OPENAI_BASE_URL", "OPENAI_API_KEY"] as const;
const DEFAULT_PROVIDER_COMMANDS = {
  kimi: ["kimi", "--agent", "explore"],
  claude: ["claude", "--permission-mode", "plan", "--disallowedTools", "Edit,Write,NotebookEdit"],
} as const;

function isolateEnv(t: TestContext): void {
  const saved = new Map<string, string | undefined>();
  for (const name of ENV_VARS) {
    saved.set(name, process.env[name]);
    delete process.env[name];
  }
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function openaiEnvelope(content: unknown): string {
  return JSON.stringify({ choices: [{ message: { role: "assistant", content } }] });
}

function completedProcess(
  stdout: string,
  stderr = "",
  status = 0,
): childProcess.SpawnSyncReturns<string> {
  return {
    pid: 12345,
    output: [null, stdout, stderr],
    stdout,
    stderr,
    status,
    signal: null,
  };
}

function failedProcess(error: Error & { code?: string }): childProcess.SpawnSyncReturns<string> {
  return {
    pid: 12345,
    output: [null, "", ""],
    stdout: "",
    stderr: "",
    status: null,
    signal: null,
    error,
  };
}

function listPromptTempDirs(): string[] {
  return readdirSync(os.tmpdir())
    .filter((name) => name.startsWith("mem-dream-prompt-"))
    .sort();
}

function extractTempPromptPath(instruction: string): string {
  const match = /"([^"]*mem-dream-prompt-[^"]*prompt\.md)"/.exec(instruction);
  assert.ok(match, `instruction should reference a quoted temp prompt file, got: ${instruction}`);
  const promptPath = match[1];
  assert.equal(path.basename(promptPath), "prompt.md");
  assert.ok(
    path.dirname(promptPath).startsWith(path.join(os.tmpdir(), "mem-dream-prompt-")),
    `temp prompt file should live under os.tmpdir(), got: ${promptPath}`,
  );
  return promptPath;
}

describe("createDreamer factory", () => {
  for (const [provider, expectedType] of [
    ["scripted", ScriptedDreamer],
    ["openai", OpenAICompatibleDreamer],
    ["kimi", CLIDreamer],
    ["claude", CLIDreamer],
    ["  KiMi  ", CLIDreamer],
  ] as const) {
    it(`returns ${expectedType.name} satisfying Dreamer for ${JSON.stringify(provider)}`, (t) => {
      isolateEnv(t);
      const dreamer = createDreamer(provider);
      assert.ok(dreamer instanceof expectedType);
      const typed: Dreamer = dreamer;
      assert.equal(typeof typed.completeJson, "function");
    });
  }

  for (const badProvider of ["", "   ", "anthropic", "gpt", null, undefined, 123, ["kimi"], true]) {
    it(`rejects invalid provider ${String(badProvider)}`, () => {
      assert.throws(() => createDreamer(badProvider as string), /provider/);
    });
  }

  it("forwards options to scripted, openai, and CLI providers", async () => {
    const handler: StageHandler = (payload) => ({
      corrections: [{ note_id: payload.note_id }],
    });
    const scripted = createDreamer("scripted", { handlers: { audit: handler } });
    assert.ok(scripted instanceof ScriptedDreamer);
    assert.deepEqual(await scripted.completeJson("audit", { note_id: "n1" }), {
      corrections: [{ note_id: "n1" }],
    });

    const directHandlers = createDreamer("scripted", { audit: handler });
    assert.ok(directHandlers instanceof ScriptedDreamer);
    assert.deepEqual(await directHandlers.completeJson("audit", { note_id: "n2" }), {
      corrections: [{ note_id: "n2" }],
    });

    const cli = createDreamer("claude", { timeout: 12 });
    assert.ok(cli instanceof CLIDreamer);
    assert.deepEqual(cli.command, [...DEFAULT_PROVIDER_COMMANDS.claude]);
    assert.equal(cli.timeout, 12);

    const customCli = createDreamer("kimi", { command: ["kimi", "--agent-file", "dreamer.md"] });
    assert.ok(customCli instanceof CLIDreamer);
    assert.deepEqual(customCli.command, ["kimi", "--agent-file", "dreamer.md"]);

    const openai = createDreamer("openai", {
      model: "m",
      apiKey: "k",
      baseUrl: "http://localhost:11434/v1/",
    });
    assert.ok(openai instanceof OpenAICompatibleDreamer);
    assert.equal(openai.model, "m");
    assert.equal(openai.apiKey, "k");
    assert.equal(openai.baseUrl, "http://localhost:11434/v1");

    assert.throws(() => createDreamer("scripted", [] as unknown as Record<string, unknown>), /options/);
  });

  it("uses the read-only provider preset when options explicitly set command to undefined", () => {
    for (const provider of ["kimi", "claude"] as const) {
      const dreamer = createDreamer(provider, { command: undefined });
      assert.ok(dreamer instanceof CLIDreamer);
      assert.deepEqual(dreamer.command, [...DEFAULT_PROVIDER_COMMANDS[provider]]);
    }
  });
});

describe("extractJson", () => {
  const validCases: Array<[string, Record<string, unknown>]> = [
    ['{"corrections": []}', { corrections: [] }],
    ['  \n  {"a": 1, "b": [true, null, "你好"]}  \n', { a: 1, b: [true, null, "你好"] }],
    ['```json\n{"pages": [], "archive_notes": []}\n```', { pages: [], archive_notes: [] }],
    ['```json\n{"a": 1}```', { a: 1 }],
    ['```JSON\r\n{"a": 1}\r\n```', { a: 1 }],
    ['```\n{"a": 1}\n```', { a: 1 }],
    ['Output:\n```json\n{"promoted": ["n1"], "demoted": []}\n```\nDone.', { promoted: ["n1"], demoted: [] }],
    ['Result: {"corrections": [{"note_id": "n1"}]} (end)', { corrections: [{ note_id: "n1" }] }],
    ['{"a": 1}\n\nNote: trailing explanation after raw JSON.', { a: 1 }],
    ['```bash\nls -la\n```\n```json\n{"ok": true}\n```', { ok: true }],
    ['```json {"inline": true} ```', { inline: true }],
    ['Prose with {brace} first\n```json\n{"a": 1}\n```', { a: 1 }],
    ['Broken {"bad": } then {"good": [1, {"k": "}"}]} end', { good: [1, { k: "}" }] }],
    ['{"a": 1} {"b": 2}', { a: 1 }],
    ['{"unterminated": \n {"nested": "ok"}', { nested: "ok" }],
    ['{"text": "escaped \\" quote and } brace", "ok": true} tail', { text: 'escaped " quote and } brace', ok: true }],
  ];
  for (const [text, expected] of validCases) {
    it(`parses JSON object from ${JSON.stringify(text.slice(0, 50))}`, () => {
      assert.deepEqual(extractJson(text), expected);
    });
  }

  for (const text of [
    "[1, 2, 3]",
    "[]",
    '"just a string"',
    "42",
    "3.14",
    "true",
    "false",
    "null",
    "```json\n[1, 2, 3]\n```",
    '```json\n"string"\n```',
  ]) {
    it(`rejects non-object JSON ${JSON.stringify(text)}`, () => {
      assert.throws(() => extractJson(text), (err: unknown) => {
        assert.ok(err instanceof DreamerError);
        assert.match(err.message, /JSON object/);
        return true;
      });
    });
  }

  for (const text of [
    "",
    "   \n\t  ",
    "No JSON here at all.",
    '{"unterminated": ',
    "```json\n{broken: true}\n```",
    "```python\nprint({'a': 1})\n```",
  ]) {
    it(`rejects invalid or missing JSON ${JSON.stringify(text)}`, () => {
      assert.throws(() => extractJson(text), DreamerError);
    });
  }

  for (const badInput of [null, undefined, 123, { a: 1 }, ["a"], Buffer.from('{"a": 1}'), true]) {
    it(`rejects non-string input ${String(badInput)}`, () => {
      assert.throws(() => extractJson(badInput as unknown as string), (err: unknown) => {
        assert.ok(err instanceof DreamerError);
        assert.match(err.message, /str/);
        return true;
      });
    });
  }

  it("caps error snippets at 200 code points", () => {
    const longProse = "月".repeat(250);
    assert.throws(() => extractJson(longProse), (err: unknown) => {
      assert.ok(err instanceof DreamerError);
      const match = /\(snippet: (.*)\)$/.exec(err.message);
      assert.ok(match);
      const snippet = JSON.parse(match[1]) as string;
      assert.equal(Array.from(snippet).length, 200);
      return true;
    });
  });
});

describe("buildStagePrompt", () => {
  it("renders deterministic sorted 2-space JSON with Unicode preserved", () => {
    const prompt = buildStagePrompt("audit", {
      notes: [{ id: "note-1", body: "月见山" }],
      b: 1,
      a: [true, null],
      "2": "two",
      "10": "ten",
    });
    const expectedPayload = [
      "{",
      '  "10": "ten",',
      '  "2": "two",',
      '  "a": [',
      "    true,",
      "    null",
      "  ],",
      '  "b": 1,',
      '  "notes": [',
      "    {",
      '      "body": "月见山",',
      '      "id": "note-1"',
      "    }",
      "  ]",
      "}",
    ].join("\n");
    assert.equal(
      prompt,
      "Dreaming stage: audit\n\n" +
        "Return ONLY a single valid JSON object for this stage " +
        "(raw JSON or a ```json fenced block; no commentary).\n\n" +
        `Payload:\n${expectedPayload}\n`,
    );
    assert.deepEqual([...DREAM_STAGES], ["audit", "consolidate", "curate"]);
    assert.match(SYSTEM_PROMPT, /Return ONLY one valid JSON object/);
    assert.match(SYSTEM_PROMPT, /provenance citations verbatim/);
  });

  it("rejects invalid stage, non-dict payload, and non-serializable values", () => {
    for (const badStage of ["", "  \n", 123, null]) {
      assert.throws(() => buildStagePrompt(badStage as string, {}), /stage/);
    }
    for (const badPayload of [[], null, "str", 42]) {
      assert.throws(
        () => buildStagePrompt("audit", badPayload as unknown as Record<string, unknown>),
        /payload/,
      );
    }
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    for (const badValue of [
      circular,
      { fn: () => 1 },
      { u: undefined },
      { b: 1n },
      { d: new Date() },
      { n: Number.NaN },
      { inf: Number.POSITIVE_INFINITY },
    ]) {
      assert.throws(
        () => buildStagePrompt("audit", badValue),
        (err: unknown) => {
          assert.ok(err instanceof DreamerError);
          assert.match(err.message, /not JSON-serializable/);
          return true;
        },
      );
    }
    const shared = { v: 1 };
    assert.match(buildStagePrompt("audit", { x: shared, y: shared }), /"x"/);
  });
});

describe("ScriptedDreamer", () => {
  it("returns exact default stage responses", async () => {
    const dreamer = new ScriptedDreamer();
    assert.deepEqual(await dreamer.completeJson("audit", { notes: [] }), { corrections: [] });
    assert.deepEqual(await dreamer.completeJson("consolidate", { notes: [] }), {
      pages: [],
      archive_notes: [],
      link_repairs: [],
    });
    assert.deepEqual(await dreamer.completeJson("curate", { current_memory_md: "# Memory Index\n" }), {
      memory_md: "# Memory Index\n",
      promoted: [],
      demoted: [],
    });
    assert.deepEqual(await dreamer.completeJson("curate", {}), {
      memory_md: "",
      promoted: [],
      demoted: [],
    });
  });

  it("gives custom handlers precedence and tracks hasCustomHandler", async () => {
    const seen: Record<string, unknown>[] = [];
    const dreamer = new ScriptedDreamer({
      handlers: {
        audit: (payload) => {
          seen.push(payload);
          return { corrections: [{ note_id: "note-1", new_status: "verified" }] };
        },
      },
    });
    const payload = { notes: [{ id: "note-1" }] };
    assert.deepEqual(await dreamer.completeJson("audit", payload), {
      corrections: [{ note_id: "note-1", new_status: "verified" }],
    });
    assert.deepEqual(seen, [payload]);
    assert.equal(dreamer.hasCustomHandler("audit"), true);
    assert.equal(dreamer.hasCustomHandler("consolidate"), false);
    assert.deepEqual(await dreamer.completeJson("consolidate", {}), {
      pages: [],
      archive_notes: [],
      link_repairs: [],
    });
  });

  it("copies handler maps and returns fresh result objects", async () => {
    const handlers: Record<string, StageHandler> = {
      custom: (payload) => ({ echo: payload.value, items: [] }),
    };
    const dreamer = new ScriptedDreamer(handlers);
    delete handlers.custom;

    const first = await dreamer.completeJson("custom", { value: 7 });
    (first.items as string[]).push("mutated");
    const second = await dreamer.completeJson("custom", { value: 7 });
    assert.deepEqual(second, { echo: 7, items: [] });

    await assert.rejects(new ScriptedDreamer().completeJson("unknown-stage", {}), (err: unknown) => {
      assert.ok(err instanceof DreamerError);
      assert.match(err.message, /No handler registered.*unknown-stage/);
      return true;
    });
  });

  it("supports subclass defaultHandler overrides and static registration without touching custom handlers", async () => {
    class RuleBasedDreamer extends ScriptedDreamer {
      override defaultHandler(stage: string): StageHandler | undefined {
        if (stage === "audit") {
          return () => ({ corrections: [{ rule: "east->west" }] });
        }
        return super.defaultHandler(stage);
      }
    }

    const custom = new ScriptedDreamer({ handlers: { audit: () => ({ corrections: [] }) } });
    const ruleBased = new RuleBasedDreamer();
    assert.equal(ruleBased.hasCustomHandler("audit"), false);
    assert.deepEqual(await ruleBased.completeJson("audit", {}), {
      corrections: [{ rule: "east->west" }],
    });
    assert.deepEqual(await custom.completeJson("audit", {}), { corrections: [] });

    const original = ScriptedDreamer.DEFAULT_HANDLERS.audit;
    try {
      ScriptedDreamer.registerDefaultHandler("audit", () => ({ corrections: [{ registered: true }] }));
      assert.deepEqual(await ruleBased.completeJson("audit", {}), {
        corrections: [{ rule: "east->west" }],
      });
      assert.deepEqual(await new ScriptedDreamer().completeJson("audit", {}), {
        corrections: [{ registered: true }],
      });
      assert.deepEqual(await custom.completeJson("audit", {}), { corrections: [] });
      assert.equal(typeof ScriptedDreamer.defaultHandler("audit"), "function");
      assert.deepEqual(await ScriptedDreamer.defaultHandler("audit", {}), {
        corrections: [{ registered: true }],
      });
      assert.equal(ScriptedDreamer.defaultHandler("missing-stage"), undefined);
    } finally {
      if (original) {
        ScriptedDreamer.DEFAULT_HANDLERS.audit = original;
      }
    }
  });

  it("supports async handlers", async () => {
    const dreamer = new ScriptedDreamer({
      handlers: {
        audit: async (payload) => {
          await new Promise((resolve) => setImmediate(resolve));
          return { corrections: [], echoed: payload.id };
        },
      },
    });
    assert.deepEqual(await dreamer.completeJson("audit", { id: "async-1" }), {
      corrections: [],
      echoed: "async-1",
    });
  });

  it("avoids Object.prototype key collisions", async () => {
    const dreamer = new ScriptedDreamer();
    assert.equal(dreamer.hasCustomHandler("toString"), false);
    assert.equal(dreamer.hasCustomHandler("__proto__"), false);
    assert.equal(dreamer.hasCustomHandler("constructor"), false);

    const originalProto = Object.getPrototypeOf({});
    ScriptedDreamer.registerDefaultHandler("__proto__", () => ({ ok: true }));
    try {
      assert.deepEqual(await dreamer.completeJson("__proto__", {}), { ok: true });
      assert.equal(Object.getPrototypeOf({}), originalProto);
      assert.equal(({} as Record<string, unknown>).ok, undefined);
    } finally {
      delete ScriptedDreamer.DEFAULT_HANDLERS.__proto__;
    }
  });

  it("rejects invalid handler maps", () => {
    const badHandlers: unknown[] = [
      ["not", "a", "mapping"],
      "kimi",
      42,
      { handlers: { audit: "not-callable" } },
      { audit: "not-callable" },
      { handlers: { "": () => ({}) } },
      { handlers: { "  ": () => ({}) } },
      new Map([[123, () => ({})]]),
    ];
    for (const handlers of badHandlers) {
      assert.throws(() => new ScriptedDreamer(handlers as never), /handler|stage|mapping/);
    }
    assert.throws(() => ScriptedDreamer.registerDefaultHandler("", () => ({})), /stage/);
    assert.throws(
      () => ScriptedDreamer.registerDefaultHandler("audit", "nope" as unknown as StageHandler),
      /callable/,
    );
  });

  it("rejects non-dict handler results and invalid completeJson arguments", async () => {
    for (const badResult of [[], null, undefined, "str"]) {
      const dreamer = new ScriptedDreamer({
        handlers: { audit: () => badResult as unknown as Record<string, unknown> },
      });
      await assert.rejects(dreamer.completeJson("audit", {}), (err: unknown) => {
        assert.ok(err instanceof DreamerError);
        assert.match(err.message, /expected dict/);
        return true;
      });
    }

    const dreamer = new ScriptedDreamer();
    await assert.rejects(dreamer.completeJson("", {}), /stage/);
    await assert.rejects(dreamer.completeJson("audit", [] as unknown as Record<string, unknown>), /payload/);
  });
});

describe("OpenAICompatibleDreamer", () => {
  it("posts chat completion with fetch + AbortSignal and parses fenced JSON", async (t) => {
    isolateEnv(t);
    process.env.OPENAI_API_KEY = "env-key";
    process.env.MEM_LLM_MODEL = "env-model";
    process.env.OPENAI_BASE_URL = "https://env.example/v1";

    const dreamer = new OpenAICompatibleDreamer({
      model: "gpt-test",
      baseUrl: "https://api.example.com/v1/",
      apiKey: "explicit-key",
      timeout: 15,
    });
    const reply = '```json\n{"corrections": [{"note_id": "note-1", "new_status": "stale"}]}\n```';
    const fetchMock = t.mock.method(globalThis, "fetch", async () =>
      jsonResponse(openaiEnvelope(reply)),
    );

    const result = await dreamer.completeJson("audit", {
      notes: [{ id: "note-1", body: "月见山" }],
    });
    assert.deepEqual(result, { corrections: [{ note_id: "note-1", new_status: "stale" }] });
    assert.equal(fetchMock.mock.callCount(), 1);

    const call = fetchMock.mock.calls[0];
    assert.equal(call.arguments[0], "https://api.example.com/v1/chat/completions");
    const init = call.arguments[1];
    assert.ok(init);
    assert.equal(init.method, "POST");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("Authorization"), "Bearer explicit-key");
    assert.equal(headers.get("Content-Type"), "application/json");
    assert.equal(headers.get("Accept"), "application/json");
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.signal.aborted, false);

    const body = JSON.parse(String(init.body)) as {
      model: string;
      temperature: number;
      messages: Array<{ role: string; content: string }>;
    };
    assert.equal(body.model, "gpt-test");
    assert.equal(body.temperature, 0);
    assert.deepEqual(
      body.messages.map((m) => m.role),
      ["system", "user"],
    );
    assert.equal(body.messages[0].content, SYSTEM_PROMPT);
    assert.match(body.messages[1].content, /audit/);
    assert.match(body.messages[1].content, /月见山/);
  });

  it("reads environment variables and falls back to DEFAULT_BASE_URL", async (t) => {
    isolateEnv(t);
    assert.equal(new OpenAICompatibleDreamer().baseUrl, DEFAULT_BASE_URL);

    process.env.MEM_LLM_MODEL = "env-model";
    process.env.OPENAI_API_KEY = "env-key";
    process.env.OPENAI_BASE_URL = "http://localhost:11434/v1/";
    const configured = new OpenAICompatibleDreamer();
    const fetchMock = t.mock.method(globalThis, "fetch", async () =>
      jsonResponse(openaiEnvelope('{"pages": []}')),
    );

    assert.deepEqual(await configured.completeJson("consolidate", {}), { pages: [] });
    const call = fetchMock.mock.calls[0];
    assert.equal(call.arguments[0], "http://localhost:11434/v1/chat/completions");
    const headers = new Headers(call.arguments[1]?.headers);
    assert.equal(headers.get("Authorization"), "Bearer env-key");
    assert.equal(
      (JSON.parse(String(call.arguments[1]?.body)) as { model: string }).model,
      "env-model",
    );
  });

  for (const badKey of [undefined, "", "   "]) {
    it(`raises without network when API key is ${JSON.stringify(badKey)}`, async (t) => {
      isolateEnv(t);
      const dreamer = new OpenAICompatibleDreamer({ model: "gpt-test", apiKey: badKey });
      const fetchMock = t.mock.method(globalThis, "fetch", async () => jsonResponse({}));
      await assert.rejects(dreamer.completeJson("audit", {}), (err: unknown) => {
        assert.ok(err instanceof DreamerError);
        assert.match(err.message, /API key/);
        return true;
      });
      assert.equal(fetchMock.mock.callCount(), 0);
    });
  }

  for (const badModel of [undefined, "", "   "]) {
    it(`raises without network when model is ${JSON.stringify(badModel)}`, async (t) => {
      isolateEnv(t);
      const dreamer = new OpenAICompatibleDreamer({ model: badModel, apiKey: "sk-test" });
      const fetchMock = t.mock.method(globalThis, "fetch", async () => jsonResponse({}));
      await assert.rejects(dreamer.completeJson("audit", {}), (err: unknown) => {
        assert.ok(err instanceof DreamerError);
        assert.match(err.message, /model/);
        return true;
      });
      assert.equal(fetchMock.mock.callCount(), 0);
    });
  }

  it("supports content part lists and legacy text choices", async (t) => {
    isolateEnv(t);
    const dreamer = new OpenAICompatibleDreamer({ model: "m", apiKey: "k" });
    t.mock.method(globalThis, "fetch", async () =>
      jsonResponse({
        choices: [
          {
            message: {
              content: [
                { type: "text", text: '{"memory_md": ' },
                { type: "text", text: '"# Memory Index\\n", "promoted": []}' },
              ],
            },
          },
        ],
      }),
    );
    assert.deepEqual(await dreamer.completeJson("curate", {}), {
      memory_md: "# Memory Index\n",
      promoted: [],
    });

    t.mock.restoreAll();
    t.mock.method(globalThis, "fetch", async () =>
      jsonResponse({ choices: [{ text: '{"pages": []}' }] }),
    );
    assert.deepEqual(await dreamer.completeJson("consolidate", {}), { pages: [] });
  });

  it("raises DreamerError on HTTP errors without leaking API keys", async (t) => {
    isolateEnv(t);
    const dreamer = new OpenAICompatibleDreamer({
      model: "gpt-test",
      baseUrl: "https://api.example.com/v1",
      apiKey: "sk-secret",
    });
    t.mock.method(globalThis, "fetch", async () =>
      jsonResponse('{"error": {"message": "rate limit exceeded for sk-secret"}}', 429),
    );
    await assert.rejects(dreamer.completeJson("audit", {}), (err: unknown) => {
      assert.ok(err instanceof DreamerError);
      assert.match(err.message, /429/);
      assert.match(err.message, /rate limit exceeded/);
      assert.ok(!err.message.includes("sk-secret"));
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    });

    t.mock.restoreAll();
    t.mock.method(globalThis, "fetch", async () => jsonResponse("internal error", 500));
    await assert.rejects(dreamer.completeJson("audit", {}), /500/);
  });

  const networkCases: Array<[string, () => Error]> = [
    ["connection refused", () => new TypeError("fetch failed", { cause: new Error("connection refused sk-secret") })],
    ["network down", () => new Error("network down")],
  ];
  for (const [label, makeError] of networkCases) {
    it(`wraps network error ${label} without leaking API keys`, async (t) => {
      isolateEnv(t);
      const dreamer = new OpenAICompatibleDreamer({ model: "m", apiKey: "sk-secret", timeout: 3 });
      t.mock.method(globalThis, "fetch", async () => {
        throw makeError();
      });
      await assert.rejects(dreamer.completeJson("audit", {}), (err: unknown) => {
        assert.ok(err instanceof DreamerError);
        assert.match(err.message, new RegExp(label));
        assert.ok(!err.message.includes("sk-secret"));
        return true;
      });
    });
  }

  it("wraps AbortSignal timeouts and wires AbortSignal.timeout into fetch", async (t) => {
    isolateEnv(t);
    const dreamer = new OpenAICompatibleDreamer({ model: "m", apiKey: "k", timeout: 3 });
    t.mock.method(globalThis, "fetch", async () => {
      throw new DOMException("The operation timed out", "TimeoutError");
    });
    await assert.rejects(dreamer.completeJson("audit", {}), (err: unknown) => {
      assert.ok(err instanceof DreamerError);
      assert.match(err.message, /timed out after 3s/);
      return true;
    });

    t.mock.restoreAll();
    let observedSignal: AbortSignal | undefined;
    t.mock.method(globalThis, "fetch", (_url: unknown, init?: { signal?: AbortSignal | null }) => {
      observedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) {
          reject(new Error("missing AbortSignal"));
          return;
        }
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        const keepAlive = setTimeout(() => {
          reject(new Error("expected AbortSignal to abort fetch"));
        }, 5_000);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(keepAlive);
            reject(signal.reason);
          },
          { once: true },
        );
      });
    });
    const fast = new OpenAICompatibleDreamer({ model: "m", apiKey: "k", timeoutMs: 15 });
    await assert.rejects(fast.completeJson("audit", {}), (err: unknown) => {
      assert.ok(err instanceof DreamerError);
      assert.match(err.message, /timed out/);
      return true;
    });
    assert.ok(observedSignal instanceof AbortSignal);
    assert.equal(observedSignal.aborted, true);
  });

  const malformedCases: Array<[string, RegExp]> = [
    ["not json", /not valid JSON/],
    ["[]", /JSON object/],
    ['{"choices": []}', /choices/],
    ['{"choices": [{"message": {}}]}', /content/],
    ['{"error": {"message": "bad model"}}', /bad model/],
    [openaiEnvelope("not json from model"), /JSON object/],
    [openaiEnvelope("[1, 2]"), /JSON object/],
    ['{"error": {"message": "invalid key sk-secret"}}', /\[REDACTED\]/],
  ];
  for (const [payload, match] of malformedCases) {
    it(`rejects malformed API response ${payload.slice(0, 40)}`, async (t) => {
      isolateEnv(t);
      const dreamer = new OpenAICompatibleDreamer({ model: "m", apiKey: "sk-secret" });
      t.mock.method(globalThis, "fetch", async () => jsonResponse(payload));
      await assert.rejects(dreamer.completeJson("audit", {}), (err: unknown) => {
        assert.ok(err instanceof DreamerError);
        assert.match(err.message, match);
        assert.ok(!err.message.includes("sk-secret"));
        return true;
      });
    });
  }

  it("redacts API keys echoed in V8 JSON.parse SyntaxError messages on malformed 200 bodies", async (t) => {
    isolateEnv(t);
    const dreamer = new OpenAICompatibleDreamer({ model: "m", apiKey: "sk-secret" });
    t.mock.method(globalThis, "fetch", async () => jsonResponse("not json sk-secret"));
    await assert.rejects(dreamer.completeJson("audit", {}), (err: unknown) => {
      assert.ok(err instanceof DreamerError);
      assert.match(err.message, /not valid JSON/);
      assert.match(err.message, /\[REDACTED\]/);
      assert.ok(!err.message.includes("sk-secret"));
      return true;
    });
  });

  it("rejects invalid timeouts and non-string settings", (t) => {
    isolateEnv(t);
    for (const badTimeout of [0, -1, true, "60", Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(
        () => new OpenAICompatibleDreamer({ model: "m", apiKey: "k", timeout: badTimeout as number }),
        /timeout/,
      );
    }
    assert.throws(
      () => new OpenAICompatibleDreamer({ model: 123 as unknown as string, apiKey: "k" }),
      /MEM_LLM_MODEL/,
    );
  });
});

describe("CLIDreamer", () => {
  it("defaults to kimi, passes -p without shell, and parses stdout", async (t) => {
    const dreamer = new CLIDreamer();
    const runMock = t.mock.method(childProcess, "spawnSync", () =>
      completedProcess('```json\n{"corrections": [{"note_id": "n1", "new_body": "west"}]}\n```'),
    );

    const result = await dreamer.completeJson("audit", { notes: [{ id: "n1", body: "east" }] });
    assert.deepEqual(result, { corrections: [{ note_id: "n1", new_body: "west" }] });
    assert.equal(runMock.mock.callCount(), 1);

    const [file, args, options] = runMock.mock.calls[0].arguments;
    assert.equal(file, "kimi");
    assert.ok(Array.isArray(args));
    assert.equal(args[0], "-p");
    assert.match(args[1], /audit/);
    assert.match(args[1], /east/);
    assert.deepEqual(options?.stdio, ["ignore", "pipe", "pipe"]);
    assert.equal(options?.timeout, 300_000);
    assert.equal(options?.shell, false);
    assert.equal(options?.encoding, "utf8");
  });

  for (const provider of ["kimi", "claude"] as const) {
    it(`runs ${provider} via createDreamer with read-only flags before -p`, async (t) => {
      const dreamer = createDreamer(provider);
      assert.ok(dreamer instanceof CLIDreamer);
      const expectedCommand = DEFAULT_PROVIDER_COMMANDS[provider];
      assert.deepEqual(dreamer.command, [...expectedCommand]);

      const runMock = t.mock.method(childProcess, "spawnSync", () =>
        completedProcess('{"pages": []}'),
      );
      assert.deepEqual(await dreamer.completeJson("consolidate", {}), { pages: [] });
      const [file, args, options] = runMock.mock.calls[0].arguments;
      assert.equal(file, provider);
      assert.ok(Array.isArray(args));
      const flagCount = expectedCommand.length - 1;
      assert.deepEqual(args.slice(0, flagCount), expectedCommand.slice(1));
      assert.equal(args[flagCount], "-p");
      assert.equal(args.length, flagCount + 2);
      assert.match(args[flagCount + 1], /consolidate/);
      assert.equal(options?.shell, false);
    });
  }

  it("places custom command flags before -p and defensively copies command", async (t) => {
    const command = ["kimi", "--agent-file", "dreamer.md"];
    const dreamer = new CLIDreamer({ command, timeout: 45 });
    command.push("--mutated");
    const runMock = t.mock.method(childProcess, "spawnSync", () =>
      completedProcess('{"corrections": []}'),
    );

    await dreamer.completeJson("audit", {});
    const [file, args, options] = runMock.mock.calls[0].arguments;
    assert.equal(file, "kimi");
    assert.deepEqual(args?.slice(0, 3), ["--agent-file", "dreamer.md", "-p"]);
    assert.ok(!args?.includes("--mutated"));
    assert.equal(options?.timeout, 45_000);
  });

  it("preserves explicit claude command overrides verbatim without injecting flags", async (t) => {
    const command = ["claude", "--model", "sonnet"];
    const dreamer = createDreamer("claude", { command });
    assert.ok(dreamer instanceof CLIDreamer);
    assert.deepEqual(dreamer.command, ["claude", "--model", "sonnet"]);

    const runMock = t.mock.method(childProcess, "spawnSync", () =>
      completedProcess('{"corrections": []}'),
    );
    await dreamer.completeJson("audit", {});
    const [file, args] = runMock.mock.calls[0].arguments;
    assert.equal(file, "claude");
    assert.equal(args?.length, 4);
    assert.deepEqual(args?.slice(0, 3), ["--model", "sonnet", "-p"]);
    assert.ok(!args?.includes("--permission-mode"));
    assert.ok(!args?.includes("--disallowedTools"));
  });

  it("copies read-only provider presets defensively", () => {
    const first = createDreamer("kimi") as CLIDreamer;
    first.command.push("--mutated");
    const second = createDreamer("kimi") as CLIDreamer;
    assert.deepEqual(second.command, [...DEFAULT_PROVIDER_COMMANDS.kimi]);
  });

  it("validates maxArgBytes and stdinMode options", () => {
    const defaults = new CLIDreamer();
    assert.equal(defaults.maxArgBytes, 65536);
    assert.equal(defaults.stdinMode, false);
    const configured = new CLIDreamer({ maxArgBytes: 1, stdinMode: true });
    assert.equal(configured.maxArgBytes, 1);
    assert.equal(configured.stdinMode, true);

    for (const badMaxArgBytes of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      "65536",
      true,
    ]) {
      assert.throws(
        () => new CLIDreamer({ maxArgBytes: badMaxArgBytes as number }),
        /maxArgBytes/,
      );
    }
    for (const badStdinMode of ["true", 1, 0, {}, []]) {
      assert.throws(
        () => new CLIDreamer({ stdinMode: badStdinMode as boolean }),
        /stdinMode/,
      );
    }
  });

  it("passes prompts within maxArgBytes via argv, measuring UTF-8 bytes", async (t) => {
    const payload = { notes: [{ id: "n1", body: "月".repeat(100) }] };
    const prompt = buildStagePrompt("audit", payload);
    const byteLength = Buffer.byteLength(prompt, "utf8");
    assert.ok(prompt.length < byteLength);

    const before = listPromptTempDirs();
    const exact = new CLIDreamer({ maxArgBytes: byteLength });
    const runMock = t.mock.method(childProcess, "spawnSync", () =>
      completedProcess('{"corrections": []}'),
    );
    await exact.completeJson("audit", payload);
    assert.deepEqual(runMock.mock.calls[0].arguments[1], ["-p", prompt]);
    assert.deepEqual(runMock.mock.calls[0].arguments[2]?.stdio, ["ignore", "pipe", "pipe"]);

    t.mock.restoreAll();
    const multibytePayload = { notes: [{ id: "n1", body: "月".repeat(1000) }] };
    const multibytePrompt = buildStagePrompt("audit", multibytePayload);
    const multibyteBytes = Buffer.byteLength(multibytePrompt, "utf8");
    assert.ok(multibytePrompt.length < multibyteBytes - 100);
    const utf8Limited = new CLIDreamer({ maxArgBytes: multibyteBytes - 100 });
    const utf8Mock = t.mock.method(
      childProcess,
      "spawnSync",
      (_file: string, args: readonly string[]) => {
        const instruction = args[args.length - 1];
        assert.ok(!instruction.includes("月"));
        const promptPath = extractTempPromptPath(instruction);
        assert.equal(readFileSync(promptPath, "utf8"), multibytePrompt);
        return completedProcess('{"corrections": []}');
      },
    );
    await utf8Limited.completeJson("audit", multibytePayload);
    assert.equal(utf8Mock.mock.callCount(), 1);
    assert.deepEqual(listPromptTempDirs(), before);
  });

  it("spills prompts exceeding default maxArgBytes to a temp file and cleans it up on success", async (t) => {
    const dreamer = new CLIDreamer();
    const payload = { notes: [{ id: "n1", body: `start-${"月".repeat(25_000)}-end` }] };
    const expectedPrompt = buildStagePrompt("audit", payload);
    assert.ok(Buffer.byteLength(expectedPrompt, "utf8") > dreamer.maxArgBytes);
    const before = listPromptTempDirs();

    let observedDir = "";
    let observedPath = "";
    const runMock = t.mock.method(
      childProcess,
      "spawnSync",
      (
        file: string,
        args: readonly string[],
        options?: childProcess.SpawnSyncOptions,
      ) => {
        assert.equal(file, "kimi");
        assert.ok(Array.isArray(args));
        assert.equal(args.length, 2);
        assert.equal(args[0], "-p");
        const instruction = args[1];
        assert.ok(Buffer.byteLength(instruction, "utf8") < 1024);
        assert.ok(!instruction.includes("月".repeat(100)));
        assert.match(instruction, /audit/);
        assert.match(instruction, /ONLY a single valid JSON object/);

        observedPath = extractTempPromptPath(instruction);
        observedDir = path.dirname(observedPath);
        assert.equal(existsSync(observedPath), true);
        assert.equal(readFileSync(observedPath, "utf8"), expectedPrompt);
        assert.deepEqual(options?.stdio, ["ignore", "pipe", "pipe"]);
        assert.equal(options?.shell, false);
        assert.equal(options?.input, undefined);
        return completedProcess('```json\n{"corrections": []}\n```');
      },
    );

    assert.deepEqual(await dreamer.completeJson("audit", payload), { corrections: [] });
    assert.equal(runMock.mock.callCount(), 1);
    assert.equal(existsSync(observedPath), false);
    assert.equal(existsSync(observedDir), false);
    assert.deepEqual(listPromptTempDirs(), before);
  });

  it("cleans up oversized temp prompt files on non-zero exit, timeout, spawn errors, and invalid JSON", async (t) => {
    const payload = { notes: [{ id: "n1", body: "x".repeat(2048) }] };
    const expectedPrompt = buildStagePrompt("audit", payload);
    const timeoutErr = Object.assign(new Error("spawnSync kimi ETIMEDOUT"), { code: "ETIMEDOUT" });
    const enoentErr = Object.assign(new Error("spawnSync kimi ENOENT"), { code: "ENOENT" });
    const cases: Array<[string, () => childProcess.SpawnSyncReturns<string>, RegExp]> = [
      ["non-zero exit", () => completedProcess("", "agent exploded", 7), /code 7.*agent exploded/],
      ["returned timeout", () => failedProcess(timeoutErr), /timed out after 5s/],
      [
        "thrown ENOENT",
        () => {
          throw enoentErr;
        },
        /CLI executable not found/,
      ],
      ["invalid JSON", () => completedProcess("not json"), /invalid JSON/],
    ];

    for (const [label, respond, expectedError] of cases) {
      const before = listPromptTempDirs();
      const dreamer = new CLIDreamer({ maxArgBytes: 256, timeout: 5 });
      let observedDir = "";
      let observedPath = "";
      t.mock.method(childProcess, "spawnSync", (_file: string, args: readonly string[]) => {
        const promptPath = extractTempPromptPath(args[args.length - 1]);
        observedPath = promptPath;
        observedDir = path.dirname(promptPath);
        assert.equal(existsSync(promptPath), true, label);
        assert.equal(readFileSync(promptPath, "utf8"), expectedPrompt, label);
        return respond();
      });

      await assert.rejects(dreamer.completeJson("audit", payload), (err: unknown) => {
        assert.ok(err instanceof DreamerError, label);
        assert.match(err.message, expectedError, label);
        return true;
      });
      assert.equal(existsSync(observedPath), false, `${label}: prompt file removed`);
      assert.equal(existsSync(observedDir), false, `${label}: temp dir removed`);
      assert.deepEqual(listPromptTempDirs(), before, `${label}: no leaked temp dirs`);
      t.mock.restoreAll();
    }
  });

  it("pipes prompts via stdin when stdinMode is true, even when oversized", async (t) => {
    for (const body of ["short prompt", "月".repeat(30_000)]) {
      const dreamer = new CLIDreamer({
        command: ["claude", "--permission-mode", "plan"],
        stdinMode: true,
        maxArgBytes: 128,
      });
      const payload = { notes: [{ id: "n1", body }] };
      const expectedPrompt = buildStagePrompt("curate", payload);
      const before = listPromptTempDirs();
      const runMock = t.mock.method(
        childProcess,
        "spawnSync",
        (
          file: string,
          args: readonly string[],
          options?: childProcess.SpawnSyncOptions,
        ) => {
          assert.equal(file, "claude");
          assert.deepEqual(args, ["--permission-mode", "plan", "-p", "-"]);
          assert.ok(options);
          assert.equal(options.input, expectedPrompt);
          assert.deepEqual(options.stdio, ["pipe", "pipe", "pipe"]);
          assert.equal(options.shell, false);
          assert.equal(options.timeout, 300_000);
          return completedProcess('{"memory_md": "# Memory Index\\n", "promoted": [], "demoted": []}');
        },
      );

      assert.deepEqual(await dreamer.completeJson("curate", payload), {
        memory_md: "# Memory Index\n",
        promoted: [],
        demoted: [],
      });
      assert.equal(runMock.mock.callCount(), 1);
      assert.deepEqual(listPromptTempDirs(), before);
      t.mock.restoreAll();
    }
  });

  it("forwards maxArgBytes and stdinMode through createDreamer without losing read-only presets", async (t) => {
    const dreamer = createDreamer("kimi", { maxArgBytes: 128, stdinMode: true });
    assert.ok(dreamer instanceof CLIDreamer);
    assert.deepEqual(dreamer.command, [...DEFAULT_PROVIDER_COMMANDS.kimi]);
    assert.equal(dreamer.maxArgBytes, 128);
    assert.equal(dreamer.stdinMode, true);

    const runMock = t.mock.method(childProcess, "spawnSync", () =>
      completedProcess('{"corrections": []}'),
    );
    await dreamer.completeJson("audit", {});
    const [file, args, options] = runMock.mock.calls[0].arguments;
    assert.equal(file, "kimi");
    assert.deepEqual(args?.slice(0, 3), ["--agent", "explore", "-p"]);
    assert.equal(args?.[3], "-");
    assert.equal(typeof options?.input, "string");
  });

  it("raises DreamerError with stderr (or stdout fallback) on non-zero exit", async (t) => {
    const dreamer = new CLIDreamer({ command: ["claude"] });
    t.mock.method(childProcess, "spawnSync", () =>
      completedProcess("", "authentication failed", 2),
    );
    await assert.rejects(dreamer.completeJson("audit", {}), (err: unknown) => {
      assert.ok(err instanceof DreamerError);
      assert.match(err.message, /code 2/);
      assert.match(err.message, /authentication failed/);
      return true;
    });

    t.mock.restoreAll();
    t.mock.method(childProcess, "spawnSync", () => completedProcess("stdout detail", "", 3));
    await assert.rejects(dreamer.completeJson("audit", {}), /stdout detail/);
  });

  it("raises DreamerError on timeout and missing binary (returned or thrown)", async (t) => {
    const dreamer = new CLIDreamer({ timeout: 5 });
    const timeoutErr = Object.assign(new Error("spawnSync kimi ETIMEDOUT"), { code: "ETIMEDOUT" });
    t.mock.method(childProcess, "spawnSync", () => failedProcess(timeoutErr));
    await assert.rejects(dreamer.completeJson("audit", {}), (err: unknown) => {
      assert.ok(err instanceof DreamerError);
      assert.match(err.message, /timed out after 5s/);
      return true;
    });

    t.mock.restoreAll();
    const enoentErr = Object.assign(new Error("spawnSync kimi ENOENT"), { code: "ENOENT" });
    t.mock.method(childProcess, "spawnSync", () => failedProcess(enoentErr));
    await assert.rejects(dreamer.completeJson("audit", {}), (err: unknown) => {
      assert.ok(err instanceof DreamerError);
      assert.match(err.message, /not found/);
      return true;
    });

    t.mock.restoreAll();
    t.mock.method(childProcess, "spawnSync", () => {
      throw timeoutErr;
    });
    await assert.rejects(dreamer.completeJson("audit", {}), /timed out/);

    t.mock.restoreAll();
    t.mock.method(childProcess, "spawnSync", () => {
      throw enoentErr;
    });
    await assert.rejects(dreamer.completeJson("audit", {}), /not found/);
  });

  it("does not misclassify spawn errors as timeouts when the executable path contains 'timeout'", async (t) => {
    const executable = "/tmp/timeout-bin/kimi";
    const dreamer = new CLIDreamer({ command: [executable], timeout: 5 });
    const enoentErr = Object.assign(new Error(`spawnSync ${executable} ENOENT`), {
      code: "ENOENT",
    });
    t.mock.method(childProcess, "spawnSync", () => failedProcess(enoentErr));
    await assert.rejects(dreamer.completeJson("audit", {}), (err: unknown) => {
      assert.ok(err instanceof DreamerError);
      assert.match(err.message, /CLI executable not found/);
      assert.ok(!/timed out/.test(err.message));
      return true;
    });

    t.mock.restoreAll();
    t.mock.method(childProcess, "spawnSync", () => {
      throw enoentErr;
    });
    await assert.rejects(dreamer.completeJson("audit", {}), (err: unknown) => {
      assert.ok(err instanceof DreamerError);
      assert.match(err.message, /CLI executable not found/);
      assert.ok(!/timed out/.test(err.message));
      return true;
    });

    t.mock.restoreAll();
    const eaccesErr = Object.assign(new Error(`spawnSync ${executable} EACCES`), {
      code: "EACCES",
    });
    t.mock.method(childProcess, "spawnSync", () => failedProcess(eaccesErr));
    await assert.rejects(dreamer.completeJson("audit", {}), (err: unknown) => {
      assert.ok(err instanceof DreamerError);
      assert.match(err.message, /Failed to execute CLI/);
      assert.ok(!/timed out/.test(err.message));
      return true;
    });
  });

  for (const stdout of ["", "plain text without json", "[1, 2, 3]", "{broken"]) {
    it(`rejects invalid stdout ${JSON.stringify(stdout)}`, async (t) => {
      const dreamer = new CLIDreamer();
      t.mock.method(childProcess, "spawnSync", () => completedProcess(stdout));
      await assert.rejects(dreamer.completeJson("audit", {}), (err: unknown) => {
        assert.ok(err instanceof DreamerError);
        assert.match(err.message, /invalid JSON/);
        return true;
      });
    });
  }

  it("rejects invalid commands", () => {
    for (const badCommand of ["kimi", [], ["kimi", ""], [123], ["  "], { command: "kimi" }]) {
      assert.throws(() => new CLIDreamer(badCommand as never), /command/);
    }
  });

  it("rejects invalid timeouts", () => {
    for (const badTimeout of [0, -5, false, "300", Number.NaN]) {
      assert.throws(() => new CLIDreamer({ timeout: badTimeout as number }), /timeout/);
    }
  });
});

function resolvePython(): string | undefined {
  const candidates = [
    process.env.PYTHON,
    path.join(REPO_ROOT, ".venv", "bin", "python3"),
    path.join(REPO_ROOT, "python", ".venv", "bin", "python3"),
    "python3",
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    if (candidate.includes(path.sep) && !existsSync(candidate)) {
      continue;
    }
    const probe = childProcess.spawnSync(
      candidate,
      ["-c", "import sys; assert sys.version_info >= (3, 11); import mem.llm"],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, PYTHONPATH: path.join(REPO_ROOT, "python", "src") },
        encoding: "utf8",
      },
    );
    if (probe.status === 0) {
      return candidate;
    }
  }
  return undefined;
}

describe("Python reference parity", () => {
  it("matches build_stage_prompt and extract_json across shared fixtures", (t) => {
    const python = resolvePython();
    if (!python) {
      t.skip("Python >= 3.11 with mem.llm not available");
      return;
    }
    const fixtures: {
      prompts: Array<[string, Record<string, unknown>]>;
      extractions: string[];
    } = {
      prompts: [
        ["audit", { notes: [{ id: "n1", body: "月见山" }], "2": "b", "10": "a", nested: { z: 1, a: [true, null] } }],
        ["curate", { current_memory_md: "# Memory Index\n", emoji: "🌙" }],
        ["consolidate", {}],
      ],
      extractions: [
        '{"corrections": []}',
        '  \n  {"a": 1, "b": [true, null, "你好"]}  \n',
        '```json\n{"pages": [], "archive_notes": []}\n```',
        '```JSON\r\n{"a": 1}\r\n```',
        'Output:\n```json\n{"promoted": ["n1"]}\n```\nDone.',
        'Result: {"corrections": [{"note_id": "n1"}]} (end)',
        '{"a": 1}\n\nNote: trailing explanation.',
        '```bash\nls\n```\n```json\n{"ok": true}\n```',
        'Broken {"bad": } then {"good": [1, {"k": "}"}]} end',
        '{"unterminated": \n {"nested": "ok"}',
        '[1, 2, 3]',
        '```json\n[1, 2]\n```',
        '```python\nprint({"a": 1})\n```',
      ],
    };
    const script = [
      "import json, os",
      "from mem.llm import build_stage_prompt, extract_json",
      "data = json.loads(os.environ['MEM_LLM_FIXTURES'])",
      "prompts = [build_stage_prompt(s, p) for s, p in data['prompts']]",
      "extractions = []",
      "for text in data['extractions']:",
      "    try:",
      "        extractions.append({'ok': extract_json(text)})",
      "    except Exception as exc:",
      "        extractions.append({'error': type(exc).__name__})",
      "print(json.dumps({'prompts': prompts, 'extractions': extractions}, ensure_ascii=False))",
    ].join("\n");
    const proc = childProcess.spawnSync(python, ["-c", script], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        PYTHONPATH: path.join(REPO_ROOT, "python", "src"),
        MEM_LLM_FIXTURES: JSON.stringify(fixtures),
      },
      encoding: "utf8",
    });
    assert.equal(proc.status, 0, proc.stderr);
    const expected = JSON.parse(proc.stdout) as {
      prompts: string[];
      extractions: Array<{ ok?: Record<string, unknown>; error?: string }>;
    };

    assert.deepEqual(
      fixtures.prompts.map(([stage, payload]) => buildStagePrompt(stage, payload)),
      expected.prompts,
    );
    fixtures.extractions.forEach((text, index) => {
      const exp = expected.extractions[index];
      if (exp.ok !== undefined) {
        assert.deepEqual(extractJson(text), exp.ok, `fixture ${index}: ${text}`);
      } else {
        assert.throws(() => extractJson(text), DreamerError, `fixture ${index}: ${text}`);
      }
    });
  });
});
