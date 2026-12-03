import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, it } from "node:test";

import {
  DEFAULT_CONFIG,
  PROMPT_PROFILES,
  configToDict,
  parseConfig,
  validateConfig,
  type MemConfig,
} from "../../src/config.js";
import {
  DREAM_RUN_STATUSES,
  EVENT_KINDS,
  GENESIS_HASH,
  HEX_HASH_RE,
  NOTE_ID_RE,
  NOTE_STATUSES,
  ROLES,
  SEARCH_LAYERS,
  SLUG_RE,
  canonicalJson,
  computeEventHash,
  estimateTokens,
  eventHashPayload,
  isValidSlug,
  nowIso,
  parseDreamRun,
  parseMemoryNote,
  parseSearchResult,
  parseTranscriptEvent,
  parseWikiPage,
  sha256Hex,
  validateDreamRun,
  validateMemoryNote,
  validateSlug,
  validateTranscriptEvent,
  validateWikiPage,
  verifyEventHash,
  type TranscriptEvent,
  type TranscriptEventPayload,
} from "../../src/models.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

function makeEventInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    id: "evt_000001",
    session_id: "sess-mt-moon",
    seq: 1,
    role: "user",
    kind: "message",
    content: "你好，Mt. Moon！🚀 Walk out of the PokeCenter heading west.",
    prev_hash: GENESIS_HASH,
    timestamp: "2026-12-03T08:00:00.123456Z",
    metadata: {
      source: "demo",
      n: 1,
      ok: true,
      tags: ["路线", "pokemon"],
      nested: { b: 2, a: "甲" },
    },
  };
  const merged = { ...base, ...overrides };
  return {
    ...merged,
    hash:
      "hash" in overrides
        ? overrides.hash
        : computeEventHash(merged as unknown as TranscriptEventPayload),
  };
}

function resolvePython(): string {
  const candidates = [
    process.env.PYTHON,
    "python3",
    path.join(REPO_ROOT, ".venv", "bin", "python3"),
    "/opt/homebrew/bin/python3",
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    if (candidate.includes(path.sep) && !existsSync(candidate)) {
      continue;
    }
    const probe = spawnSync(
      candidate,
      ["-c", "import sys; assert sys.version_info >= (3, 11); import mem.models"],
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
  throw new Error(`No Python >= 3.11 interpreter could import mem.models (tried ${candidates.join(", ")})`);
}

describe("constants and regexes", () => {
  it("exposes the Python model constants", () => {
    assert.deepEqual([...ROLES].sort(), ["assistant", "system", "tool", "user"]);
    assert.deepEqual([...EVENT_KINDS].sort(), ["feedback", "message", "tool_call", "tool_result"]);
    assert.deepEqual([...NOTE_STATUSES].sort(), ["stale", "unverified", "verified"]);
    assert.deepEqual([...SEARCH_LAYERS].sort(), ["note", "transcript", "wiki"]);
    assert.deepEqual([...DREAM_RUN_STATUSES].sort(), ["completed", "failed", "rolled_back", "running"]);
    assert.equal(GENESIS_HASH, "0".repeat(64));
    assert.ok(HEX_HASH_RE.test(GENESIS_HASH));
    assert.ok(NOTE_ID_RE.test("note-20261203-abcdef"));
    assert.ok(!NOTE_ID_RE.test("note-2026123-abcdef"));
    assert.ok(!NOTE_ID_RE.test("note-20261203-ABCDEF"));
  });

  it("matches slug rules including rejection of trailing newlines", () => {
    for (const slug of ["a", "0", "mt-moon", "pokemon-red-101", "a-1-b"]) {
      assert.equal(isValidSlug(slug), true, slug);
      assert.equal(validateSlug(slug), slug);
      assert.ok(SLUG_RE.test(slug));
    }
    for (const slug of ["", "A", "Mt-Moon", "foo_bar", "-foo", "..", "../x", "foo\n", "中文", "foo.bar"]) {
      assert.equal(isValidSlug(slug), false, JSON.stringify(slug));
      assert.throws(() => validateSlug(slug), /slug/);
    }
  });
});

describe("nowIso", () => {
  it("returns UTC ISO8601 with Z suffix and microsecond precision", () => {
    const first = nowIso();
    const second = nowIso();
    assert.match(first, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    assert.ok(!first.includes("+00:00"));
    assert.ok(Math.abs(Date.parse(first) - Date.now()) < 5_000);
    assert.notEqual(first, second);
    assert.ok(second > first);
  });
});

describe("estimateTokens", () => {
  const cases: Array<[string, number]> = [
    ["", 0],
    ["   \n\t\r  ", 0],
    ["\u3000", 0],
    ["a", 1],
    ["abcd", 1],
    ["abcde", 2],
    ["a".repeat(8), 2],
    ["a".repeat(9), 3],
    ["hello world", 4],
    ["Hello, world!", 6],
    ["foo_bar123", 3],
    ["foo_bar123!", 4],
    ["你", 1],
    ["你好世界", 4],
    ["你好，世界！", 6],
    ["Hello 世界!", 5],
    ["使用 Python 3.12 编程", 9],
    ["🚀", 1],
    ["a🚀b", 3],
    ["😀😃😄😁😆", 5],
    ["👨‍💻", 3],
    ["café", 2],
    ["日本語", 3],
    ["한국어", 3],
    ["\u2028\u2029", 0],
  ];

  for (const [text, expected] of cases) {
    it(`counts ${JSON.stringify(text)} as ${expected}`, () => {
      assert.equal(estimateTokens(text), expected);
    });
  }

  it("rejects non-string input", () => {
    for (const bad of [null, undefined, 42, {}, ["a"]]) {
      assert.throws(() => estimateTokens(bad as never), /text must be a str/);
    }
  });
});

describe("canonicalJson and sha256Hex", () => {
  it("recursively sorts keys without reordering arrays or escaping Unicode", () => {
    const value = {
      zebra: [3, 1, { y: "你好", x: "🚀" }],
      apple: { d: 2, c: 1 },
      nil: null,
      flag: true,
    };
    assert.equal(
      canonicalJson(value),
      '{"apple":{"c":1,"d":2},"flag":true,"nil":null,"zebra":[3,1,{"x":"🚀","y":"你好"}]}',
    );
  });

  it("sorts object keys by Unicode code point like Python sort_keys=True", () => {
    const astralKey = "\u{1F600}";
    const bmpKey = "\uE000";
    assert.equal(
      canonicalJson({ [astralKey]: 1, [bmpKey]: 2, a: 3 }),
      `{"a":3,"${bmpKey}":2,"${astralKey}":1}`,
    );
  });

  it("escapes control characters, quotes, and backslashes like json.dumps", () => {
    assert.equal(canonicalJson('\u0000\u001f\n\r\t"\\/'), '"\\u0000\\u001f\\n\\r\\t\\"\\\\/"');
  });

  it("matches JSON.stringify for nested integer payloads", () => {
    const payload = { b: -5, a: [0, 1, { z: "text", y: false }] };
    assert.equal(canonicalJson(payload), '{"a":[0,1,{"y":false,"z":"text"}],"b":-5}');
  });

  it("rejects unsupported and non-portable values", () => {
    const invalid: unknown[] = [
      undefined,
      () => 1,
      Symbol("x"),
      10n,
      NaN,
      Infinity,
      -Infinity,
      0.5,
      1.0 + Number.EPSILON,
      Number.MAX_SAFE_INTEGER + 1,
      new Date(),
      new Map(),
      [undefined],
      Array(2),
      { a: undefined },
    ];
    for (const value of invalid) {
      assert.throws(() => canonicalJson(value));
    }
  });

  it("computes SHA-256 hex digests over UTF-8", () => {
    assert.equal(sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    assert.equal(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

describe("MemConfig", () => {
  it("provides Python-compatible defaults and partial parsing", () => {
    assert.deepEqual(parseConfig(), {
      max_context_lines: 200,
      max_context_bytes: 25600,
      prompt_profile: "minimal",
      borges_ratio_warn: 0.8,
    });
    assert.deepEqual(parseConfig({}), DEFAULT_CONFIG);
    assert.ok(Object.isFrozen(DEFAULT_CONFIG));
    assert.deepEqual(PROMPT_PROFILES, ["minimal", "guided"]);

    const guided = parseConfig({ prompt_profile: "guided" });
    assert.equal(guided.prompt_profile, "guided");
    assert.deepEqual(parseConfig(configToDict(guided)), guided);
    assert.equal(parseConfig({ borges_ratio_warn: 1 }).borges_ratio_warn, 1);
  });

  it("rejects invalid config values", () => {
    const invalidCases: Array<[string, unknown]> = [
      ["max_context_lines", 0],
      ["max_context_lines", -1],
      ["max_context_lines", true],
      ["max_context_lines", 10.5],
      ["max_context_lines", "200"],
      ["max_context_lines", null],
      ["max_context_bytes", 0],
      ["max_context_bytes", -256],
      ["max_context_bytes", false],
      ["max_context_bytes", 100.5],
      ["prompt_profile", "verbose"],
      ["prompt_profile", "MINIMAL"],
      ["prompt_profile", ""],
      ["prompt_profile", null],
      ["borges_ratio_warn", 0],
      ["borges_ratio_warn", -0.1],
      ["borges_ratio_warn", NaN],
      ["borges_ratio_warn", Infinity],
      ["borges_ratio_warn", -Infinity],
      ["borges_ratio_warn", true],
      ["borges_ratio_warn", "0.8"],
      ["borges_ratio_warn", null],
    ];
    for (const [field, badValue] of invalidCases) {
      assert.throws(() => parseConfig({ [field]: badValue }), new RegExp(field), `${field}=${String(badValue)}`);
    }
  });

  it("rejects unknown fields, missing fields in validateConfig, and non-mappings", () => {
    assert.throws(() => parseConfig({ max_context_line: 100 }), /Unknown MemConfig fields/);
    assert.throws(() => parseConfig(null), /expects a mapping/);
    assert.throws(() => parseConfig([]), /expects a mapping/);
    assert.throws(() => validateConfig({ max_context_lines: 200 }), /must be an int/);
    const config: MemConfig = parseConfig();
    assert.notEqual(validateConfig(config), config);
  });
});

describe("TranscriptEvent", () => {
  it("round-trips, hashes, and verifies tampering", () => {
    const event = parseTranscriptEvent(makeEventInput());
    assert.equal(verifyEventHash(event), true);
    assert.equal(computeEventHash(event), event.hash);

    const restored = parseTranscriptEvent(structuredClone(event));
    assert.deepEqual(restored, event);
    assert.notEqual(restored.metadata, event.metadata);

    const tampered: TranscriptEvent = { ...event, content: "tampered" };
    assert.equal(verifyEventHash(tampered), false);
    assert.equal(verifyEventHash({ ...event, hash: "A".repeat(64) }), false);

    const next = parseTranscriptEvent(
      makeEventInput({
        id: "evt_000002",
        seq: 2,
        role: "assistant",
        content: "Heading west.",
        prev_hash: event.hash,
        metadata: {},
      }),
    );
    assert.equal(next.prev_hash, event.hash);
    assert.equal(verifyEventHash(next), true);
  });

  it("fills optional timestamp and metadata defaults", () => {
    const input = makeEventInput({ metadata: {} });
    delete input.timestamp;
    delete input.metadata;
    const event = parseTranscriptEvent(input);
    assert.match(event.timestamp, /Z$/);
    assert.deepEqual(event.metadata, {});
    assert.equal(verifyEventHash(event), false);
    event.hash = computeEventHash(event);
    assert.equal(verifyEventHash(event), true);
  });

  it("rejects invalid fields, missing required keys, and unknown keys", () => {
    const invalidOverrides: Array<[Record<string, unknown>, RegExp]> = [
      [{ role: "admin" }, /Invalid role/],
      [{ kind: "unknown" }, /Invalid kind/],
      [{ seq: 0 }, /seq/],
      [{ seq: -1 }, /seq/],
      [{ seq: true }, /seq/],
      [{ session_id: "../escape" }, /session_id/],
      [{ session_id: "a/b" }, /session_id/],
      [{ session_id: "a\\b" }, /session_id/],
      [{ id: "" }, /id/],
      [{ prev_hash: "xyz" }, /prev_hash/],
      [{ hash: "A".repeat(64) }, /hash/],
      [{ metadata: ["not", "a", "dict"] }, /metadata/],
    ];
    for (const [overrides, pattern] of invalidOverrides) {
      assert.throws(() => validateTranscriptEvent(makeEventInput(overrides)), pattern);
    }

    const missing = makeEventInput();
    delete missing.hash;
    assert.throws(() => parseTranscriptEvent(missing), /missing required fields/);

    const unknown = { ...makeEventInput(), extra: 1 };
    assert.throws(() => parseTranscriptEvent(unknown), /unknown fields/);
  });
});

describe("cross-language Python parity", () => {
  it("matches the Python reference SHA-256 hash and canonical JSON exactly", () => {
    const python = resolvePython();
    const event = parseTranscriptEvent(makeEventInput());
    const script = [
      "import json, sys",
      "from mem.models import TranscriptEvent, now_iso",
      "data = json.loads(sys.stdin.read())",
      "unsigned = TranscriptEvent.from_dict({**data, 'hash': '0' * 64})",
      "computed = unsigned.compute_hash()",
      "signed = TranscriptEvent.from_dict({**data, 'hash': computed})",
      "ts_signed = TranscriptEvent.from_dict(data)",
      "print(json.dumps({",
      "  'hash': computed,",
      "  'python_verifies_ts_hash': ts_signed.verify_hash(),",
      "  'canonical': json.dumps(unsigned.hash_payload(), sort_keys=True, separators=(',', ':'), ensure_ascii=False),",
      "  'now_iso': now_iso(),",
      "}, ensure_ascii=False))",
    ].join("\n");

    const proc = spawnSync(python, ["-c", script], {
      cwd: REPO_ROOT,
      env: { ...process.env, PYTHONPATH: path.join(REPO_ROOT, "python", "src") },
      input: JSON.stringify(event),
      encoding: "utf8",
    });
    assert.equal(proc.status, 0, proc.stderr);
    const result = JSON.parse(proc.stdout) as {
      hash: string;
      python_verifies_ts_hash: boolean;
      canonical: string;
      now_iso: string;
    };

    assert.equal(
      result.hash,
      "bafe14cfe4aeb1baf4ec695ebe76e6925197751859030a021ec062019746e705",
    );
    assert.equal(computeEventHash(event), result.hash);
    assert.equal(result.python_verifies_ts_hash, true);
    assert.equal(canonicalJson(eventHashPayload(event)), result.canonical);
    assert.equal(verifyEventHash(event), true);
    assert.match(result.now_iso, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    assert.ok(Math.abs(Date.parse(result.now_iso) - Date.now()) < 30_000);
  });
});

describe("MemoryNote", () => {
  it("applies defaults, round-trips, and defensively copies arrays", () => {
    const note = parseMemoryNote({
      id: "note-20261203-abcdef",
      session_id: "sess-1",
      body: "从月见山西侧入口离开宝可梦中心",
      tags: ["pokemon", "路线"],
      source_events: ["sess-1:evt_000001"],
    });
    assert.equal(note.status, "unverified");
    assert.equal(note.use_count, 0);

    const payload = structuredClone(note);
    const restored = parseMemoryNote(payload);
    assert.deepEqual(restored, note);

    payload.tags.push("mutated");
    assert.deepEqual(note.tags, ["pokemon", "路线"]);

    const verified = parseMemoryNote({ ...note, status: "verified", use_count: 3 });
    assert.equal(verified.status, "verified");
    assert.equal(verified.use_count, 3);
  });

  it("rejects invalid notes", () => {
    const base = { id: "note-20261203-abcdef", session_id: "sess-1", body: "rule" };
    const invalid: Array<[Record<string, unknown>, RegExp]> = [
      [{ status: "draft" }, /Invalid note status/],
      [{ body: "   \n " }, /body/],
      [{ body: "\u0085" }, /body/],
      [{ body: "\u001c\u001f" }, /body/],
      [{ session_id: "\u0085" }, /session_id/],
      [{ tags: ["ok", "\u001c"] }, /tags/],
      [{ created_at: "\u0085" }, /created_at/],
      [{ use_count: -1 }, /use_count/],
      [{ use_count: true }, /use_count/],
      [{ id: ".." }, /id/],
      [{ id: "a\\b" }, /id/],
      [{ tags: ["ok", ""] }, /tags/],
      [{ source_events: "sess-1:evt_000001" }, /source_events/],
    ];
    for (const [overrides, pattern] of invalid) {
      assert.throws(
        () =>
          validateMemoryNote({
            ...base,
            status: "unverified",
            tags: [],
            source_events: [],
            use_count: 0,
            created_at: nowIso(),
            updated_at: nowIso(),
            ...overrides,
          }),
        pattern,
      );
    }
  });

  it("accepts BOM (\\ufeff) strings without stripping them, matching Python str.strip()", () => {
    const note = parseMemoryNote({
      id: "note-20261203-abcdef",
      session_id: "sess-1",
      body: "\ufeff",
      tags: ["\ufeff"],
    });
    assert.equal(note.body, "\ufeff");
    assert.deepEqual(note.tags, ["\ufeff"]);
  });
});

describe("WikiPage", () => {
  it("round-trips valid pages with defaults", () => {
    const page = parseWikiPage({
      slug: "mt-moon",
      title: "Mt. Moon Route",
      body: "Walk out of the PokeCenter heading west. See [[pokemon-center]].",
      source_notes: ["note-20261203-abcdef"],
      source_events: ["sess-1:evt_000001"],
    });
    assert.deepEqual(parseWikiPage(structuredClone(page)), page);
    assert.throws(() => parseWikiPage({ slug: "foo\n", title: "Title", body: "body" }), /slug/);
    assert.throws(() => parseWikiPage({ slug: "ok-slug", title: " ", body: "body" }), /title/);
  });
});

describe("SearchResult", () => {
  it("round-trips and validates layer and score", () => {
    const result = parseSearchResult({
      doc_id: "wiki:mt-moon",
      layer: "wiki",
      title: "Mt. Moon",
      snippet: "west entrance",
      score: 2,
      source_events: ["sess-1:evt_000001"],
    });
    assert.deepEqual(parseSearchResult(structuredClone(result)), result);

    assert.throws(() => parseSearchResult({ ...result, layer: "transcripts" }), /layer/);
    for (const score of [-0.1, NaN, Infinity, true, "1.0"]) {
      assert.throws(() => parseSearchResult({ ...result, score }), /score/);
    }
  });
});

describe("DreamRun", () => {
  it("round-trips full reports and defaults nullable fields to null", () => {
    const run = parseDreamRun({
      run_id: "run-20261203-001",
      status: "completed",
      finished_at: nowIso(),
      stages: [{ name: "audit", corrected: 1 }],
      counts: { notes: 2, wiki_pages: 1 },
      before_memory_md: "# Memory Index\n",
      after_memory_md: "# Memory Index\n- [[mt-moon]]\n",
      bloat_check: {
        wiki_chars: 120,
        source_chars: 500,
        ratio: 0.24,
        borges_warning: false,
      },
      snapshot_id: "run-20261203-001",
      actions: [{ op: "upsert_wiki", slug: "mt-moon" }],
    });
    assert.deepEqual(parseDreamRun(structuredClone(run)), run);

    const minimal = parseDreamRun({ run_id: "run-20261203-002" });
    assert.equal(minimal.status, "completed");
    assert.equal(minimal.finished_at, null);
    assert.equal(minimal.snapshot_id, null);
    assert.equal(minimal.error, null);
    assert.equal(minimal.rolled_back_at, null);

    const rolledBack = parseDreamRun({ ...run, status: "rolled_back", rolled_back_at: nowIso() });
    assert.equal(rolledBack.status, "rolled_back");
  });

  it("rejects invalid dream runs", () => {
    assert.throws(() => parseDreamRun({ run_id: "run-1", status: "ok" }), /status/);
    assert.throws(() => parseDreamRun({ run_id: "../run-1" }), /run_id/);
    assert.throws(() => parseDreamRun({ run_id: "run-1", counts: { notes: true } }), /counts/);
    assert.throws(() => parseDreamRun({ run_id: "run-1", stages: ["audit"] }), /stages/);
    assert.throws(() => parseDreamRun({ run_id: "run-1", snapshot_id: "../snap" }), /snapshot_id/);
    assert.throws(() => parseDreamRun({ run_id: "run-1", error: "" }), /error/);
    assert.throws(() => validateDreamRun({ run_id: "run-1" }), /missing required fields/);
  });
});

describe("package constraints", () => {
  it("keeps runtime dependencies empty and imports only node built-ins or relative .js modules", () => {
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
      type: string;
    };
    assert.equal(pkg.type, "module");
    assert.deepEqual(pkg.dependencies, {});

    for (const file of ["config.ts", "models.ts"]) {
      const source = readFileSync(path.join(REPO_ROOT, "src", file), "utf8");
      const imports = source.matchAll(/from\s+["']([^"']+)["']/g);
      for (const match of imports) {
        const specifier = match[1];
        assert.ok(
          specifier.startsWith("node:") || (specifier.startsWith("./") && specifier.endsWith(".js")),
          `${file} imports disallowed specifier ${specifier}`,
        );
      }
    }
  });
});
