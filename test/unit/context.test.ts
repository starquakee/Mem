import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, type TestContext } from "node:test";

import { DEFAULT_CONFIG } from "../../src/config.js";
import {
  BudgetExceededError,
  ContextManager,
  WIKI_LINK_RE,
  countLines,
  extractLinks,
  type BudgetUsage,
} from "../../src/context.js";
import { estimateTokens } from "../../src/models.js";
import { DEFAULT_MEMORY_MD, MemStore, atomicWriteText } from "../../src/store.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

function makeTempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "mem-context-test-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeContext(root: string): ContextManager {
  return new ContextManager(new MemStore(root));
}

function resolvePython(): string {
  const candidates = [
    process.env.PYTHON,
    "python3",
    path.join(REPO_ROOT, ".venv", "bin", "python3"),
    path.join(REPO_ROOT, "python", ".venv", "bin", "python3"),
    "/opt/homebrew/bin/python3",
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    if (candidate.includes(path.sep) && !existsSync(candidate)) {
      continue;
    }
    const probe = spawnSync(
      candidate,
      ["-c", "import sys; assert sys.version_info >= (3, 11); import mem.context"],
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
  throw new Error("No Python >= 3.11 interpreter could import mem.context");
}

describe("countLines", () => {
  const cases: Array<[string, number]> = [
    ["", 0],
    ["a", 1],
    ["a\n", 1],
    ["\n", 1],
    ["a\n\n", 2],
    ["\n\n", 2],
    ["a\nb", 2],
    ["a\nb\n", 2],
    ["a\u2028b", 1],
    ["a\u2029b", 1],
    ["a\rb", 1],
    ["a\r\nb\r\n", 2],
  ];

  for (const [text, expected] of cases) {
    it(`counts ${JSON.stringify(text)} as ${expected}`, () => {
      assert.equal(countLines(text), expected);
    });
  }

  it("rejects non-string input", () => {
    for (const bad of [null, undefined, 123, true, Buffer.from("a"), ["line"], {}]) {
      assert.throws(() => countLines(bad as string), /text/);
    }
  });
});

describe("ContextManager.measure", () => {
  const cases: Array<[string, number, number]> = [
    ["", 0, 0],
    ["a", 1, 1],
    ["a\n", 1, 2],
    ["\n", 1, 1],
    ["a\n\n", 2, 3],
    ["\n\n", 2, 2],
    ["a\nb", 2, 3],
    ["a\nb\n", 2, 4],
    ["a\r\nb\r\n", 2, 6],
    ["a\rb", 1, 3],
    ["a\u2028b", 1, 5],
    ["a\x85b", 1, 4],
    [DEFAULT_MEMORY_MD, 1, 15],
    ["你好\n世界", 2, 13],
  ];

  for (const [text, expectedLines, expectedBytes] of cases) {
    it(`measures ${JSON.stringify(text)}`, (t) => {
      const cm = makeContext(makeTempDir(t));
      const usage = cm.measure(text);
      assert.equal(usage.lines, expectedLines);
      assert.equal(usage.bytes, expectedBytes);
      assert.equal(usage.bytes, Buffer.byteLength(text, "utf8"));
      assert.equal(usage.estimated_tokens, estimateTokens(text));
      assert.equal(usage.within_lines, true);
      assert.equal(usage.within_bytes, true);
      assert.equal(usage.within_budget, true);
    });
  }

  it("returns frozen snake_case wire usage for a fresh store's default MEMORY.md", (t) => {
    const cm = makeContext(makeTempDir(t));
    const usage = cm.measure(DEFAULT_MEMORY_MD);
    assert.deepEqual(usage, {
      lines: 1,
      bytes: 15,
      estimated_tokens: 5,
      within_lines: true,
      within_bytes: true,
      within_budget: true,
    });
    assert.equal(Object.isFrozen(usage), true);
    assert.deepEqual(JSON.parse(JSON.stringify(usage)), {
      lines: 1,
      bytes: 15,
      estimated_tokens: 5,
      within_lines: true,
      within_bytes: true,
      within_budget: true,
    });
  });

  const lineCases: Array<[string, number, boolean]> = [
    [Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n"), 200, true],
    [Array.from({ length: 200 }, (_, i) => `line ${i}\n`).join(""), 200, true],
    [Array.from({ length: 201 }, (_, i) => `line ${i}`).join("\n"), 201, false],
    [Array.from({ length: 201 }, (_, i) => `line ${i}\n`).join(""), 201, false],
  ];

  for (const [text, expectedLines, withinLines] of lineCases) {
    it(`enforces exact line boundary (${expectedLines} lines, trailing=${text.endsWith("\n")})`, (t) => {
      const cm = makeContext(makeTempDir(t));
      const usage = cm.measure(text);
      assert.equal(usage.lines, expectedLines);
      assert.equal(usage.bytes, Buffer.byteLength(text, "utf8"));
      assert.equal(usage.within_lines, withinLines);
      assert.equal(usage.within_bytes, true);
      assert.equal(usage.within_budget, withinLines);
    });
  }

  const byteCases: Array<[string, number, boolean]> = [
    ["a".repeat(25600), 25600, true],
    ["a".repeat(25601), 25601, false],
    ["你".repeat(8533) + "a", 25600, true],
    ["你".repeat(8533) + "ab", 25601, false],
    ["🚀".repeat(6400), 25600, true],
    ["🚀".repeat(6400) + "a", 25601, false],
    ["é".repeat(12800), 25600, true],
    ["é".repeat(12800) + "a", 25601, false],
    [`(${"界".repeat(100)})\n`, 303, true],
  ];

  for (const [label, text, expectedBytes, withinBytes] of byteCases.map(
    ([text, expectedBytes, withinBytes]): [string, string, number, boolean] => [
      `${expectedBytes}B ${text.startsWith("🚀") ? "emoji" : text.startsWith("你") ? "CJK" : text.startsWith("é") ? "2-byte" : "ASCII"}`,
      text,
      expectedBytes,
      withinBytes,
    ],
  )) {
    it(`enforces exact UTF-8 byte boundary (${label}, within=${withinBytes})`, (t) => {
      const cm = makeContext(makeTempDir(t));
      const usage = cm.measure(text);
      assert.equal(usage.lines, 1);
      assert.equal(usage.bytes, expectedBytes);
      assert.equal(usage.within_lines, true);
      assert.equal(usage.within_bytes, withinBytes);
      assert.equal(usage.within_budget, withinBytes);
    });
  }

  it("rejects fewer than 25600 code points when multibyte UTF-8 exceeds byte budget", (t) => {
    const cm = makeContext(makeTempDir(t));
    const text = "🚀".repeat(6401);
    assert.ok(text.length < 25600);
    const usage = cm.measure(text);
    assert.equal(usage.bytes, 25604);
    assert.equal(usage.within_bytes, false);
    assert.equal(usage.within_budget, false);
    assert.throws(
      () => cm.validate(text),
      (err: unknown) => {
        assert.ok(err instanceof BudgetExceededError);
        assert.deepEqual(err.usage, usage);
        return true;
      },
    );
  });

  it("enforces multibyte 200 vs 201 line boundary", (t) => {
    const cm = makeContext(makeTempDir(t));
    const line = "- 月见山西侧入口 [[mt-moon]]\n";
    const text200 = line.repeat(200);
    const text201 = line.repeat(201);

    assert.ok(Buffer.byteLength(text200, "utf8") < 25600);
    assert.doesNotThrow(() => cm.validate(text200));

    const usage201 = cm.measure(text201);
    assert.equal(usage201.lines, 201);
    assert.equal(usage201.within_bytes, true);
    assert.equal(usage201.within_lines, false);
    assert.throws(
      () => cm.validate(text201),
      (err: unknown) => {
        assert.ok(err instanceof BudgetExceededError);
        assert.deepEqual(err.usage, usage201);
        return true;
      },
    );
  });

  it("rejects lone surrogates instead of silently substituting U+FFFD", (t) => {
    const cm = makeContext(makeTempDir(t));
    for (const bad of ["\uD800", "\uDC00", "ok\uD800end", "\uD800\u0041"]) {
      assert.throws(() => cm.measure(bad), /lone surrogates/);
      assert.throws(() => cm.validate(bad), /lone surrogates/);
      assert.throws(() => cm.write(bad), /lone surrogates/);
    }
  });
});

describe("ContextManager.validate and BudgetExceededError", () => {
  it("passes at the exact dual 200-line / 25600-byte boundary", (t) => {
    const cm = makeContext(makeTempDir(t));
    const text = `${"a".repeat(127)}\n`.repeat(200);
    assert.equal(countLines(text), 200);
    assert.equal(Buffer.byteLength(text, "utf8"), 25600);
    assert.doesNotThrow(() => cm.validate(text));
  });

  it("raises BudgetExceededError with usage and exact reasons for line, byte, and combined overflow", (t) => {
    const cm = makeContext(makeTempDir(t));

    const byLines = "x\n".repeat(201);
    assert.throws(
      () => cm.validate(byLines),
      (err: unknown) => {
        assert.ok(err instanceof BudgetExceededError);
        assert.match(err.message, /lines 201 > max_context_lines 200/);
        assert.deepEqual(err.usage, cm.measure(byLines));
        assert.equal(err.usage.within_lines, false);
        assert.equal(err.usage.within_bytes, true);
        return true;
      },
    );

    const byBytes = "x".repeat(25601);
    assert.throws(
      () => cm.validate(byBytes),
      (err: unknown) => {
        assert.ok(err instanceof BudgetExceededError);
        assert.match(err.message, /bytes 25601 > max_context_bytes 25600/);
        assert.deepEqual(err.usage, cm.measure(byBytes));
        assert.equal(err.usage.within_lines, true);
        assert.equal(err.usage.within_bytes, false);
        return true;
      },
    );

    const byBoth = `${"x".repeat(150)}\n`.repeat(201);
    assert.throws(
      () => cm.validate(byBoth),
      (err: unknown) => {
        assert.ok(err instanceof BudgetExceededError);
        assert.equal(err.usage.within_lines, false);
        assert.equal(err.usage.within_bytes, false);
        assert.match(err.message, /lines 201 > max_context_lines 200/);
        assert.match(err.message, /bytes 30351 > max_context_bytes 25600/);
        return true;
      },
    );
  });

  it("supports default BudgetExceededError messages and validates its usage argument", () => {
    const usage: BudgetUsage = Object.freeze({
      lines: 201,
      bytes: 100,
      estimated_tokens: 50,
      within_lines: false,
      within_bytes: true,
      within_budget: false,
    });
    const err = new BudgetExceededError(usage);
    assert.equal(err.name, "BudgetExceededError");
    assert.equal(err.usage, usage);
    assert.match(err.message, /lines=201/);
    assert.doesNotMatch(err.message, /bytes/);

    const bothErr = new BudgetExceededError({
      ...usage,
      bytes: 30000,
      within_bytes: false,
    });
    assert.match(bothErr.message, /lines=201, bytes=30000/);

    assert.throws(() => new BudgetExceededError("not a usage" as unknown as BudgetUsage), /BudgetUsage/);
    assert.throws(
      () =>
        new BudgetExceededError({
          lines: 1,
          bytes: 2,
          estimated_tokens: 1,
          within_lines: true,
          within_bytes: true,
          within_budget: false,
        }),
      /BudgetUsage/,
    );
    assert.throws(
      () =>
        new BudgetExceededError({
          lines: -1,
          bytes: 2,
          estimated_tokens: 1,
          within_lines: true,
          within_bytes: true,
          within_budget: true,
        }),
      /BudgetUsage/,
    );
  });

  it("rejects non-string inputs across measure, validate, write, extractLinks, and brokenLinks without touching disk", (t) => {
    const store = new MemStore(makeTempDir(t));
    const cm = new ContextManager(store);
    const before = readFileSync(store.memoryPath);

    for (const bad of [null, undefined, 123, true, Buffer.from("bytes"), ["line"], {}]) {
      assert.throws(() => cm.measure(bad as string), /text/);
      assert.throws(() => cm.validate(bad as string), /text/);
      assert.throws(() => cm.write(bad as string), /text/);
      assert.throws(() => cm.extractLinks(bad as string), /text/);
      if (bad != null) {
        assert.throws(() => cm.brokenLinks(bad as string), /text/);
      }
    }
    assert.deepEqual(readFileSync(store.memoryPath), before);
  });

  it("reads custom config limits fresh on every call", (t) => {
    const store = new MemStore(makeTempDir(t));
    const cm = new ContextManager(store);
    store.writeConfig({ ...DEFAULT_CONFIG, max_context_lines: 3, max_context_bytes: 10 });

    assert.doesNotThrow(() => cm.validate("a\nb\nc\n"));
    assert.throws(() => cm.validate("a\nb\nc\nd\n"), /lines 4 > max_context_lines 3/);
    assert.throws(() => cm.validate("hello world!"), /bytes 12 > max_context_bytes 10/);

    store.writeConfig(DEFAULT_CONFIG);
    assert.doesNotThrow(() => cm.validate("a\nb\nc\nd\n"));
  });
});

describe("ContextManager.load", () => {
  it("returns verbatim content preserving CRLF, lone CR, BOM, trailing spaces, and Unicode", (t) => {
    const cm = makeContext(makeTempDir(t));
    const raw = "\uFEFF# Memory Index\r\n- [[mt-moon|月见山]] 🚀\r\n- trailing spaces   \r\n- lone\rcr\n";
    atomicWriteText(cm.store.memoryPath, raw);

    assert.equal(cm.load(), raw);
    assert.equal(cm.load(true), raw);
    assert.equal(cm.load(false), raw);
    assert.deepEqual(readFileSync(cm.store.memoryPath), Buffer.from(raw, "utf8"));
  });

  it("rejects invalid UTF-8 with a descriptive error in both strict and non-strict modes", (t) => {
    const cm = makeContext(makeTempDir(t));
    writeFileSync(cm.store.memoryPath, Buffer.from([0x23, 0x20, 0x4d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x0a, 0xff, 0xfe, 0x0a]));

    assert.throws(() => cm.load(), /not valid UTF-8/);
    assert.throws(() => cm.load(true), /not valid UTF-8/);
    assert.throws(() => cm.load(false), /not valid UTF-8/);
  });

  it("rejects non-boolean strict flag", (t) => {
    const cm = makeContext(makeTempDir(t));
    for (const bad of ["true", 1, 0, null]) {
      assert.throws(() => cm.load(bad as unknown as boolean), /strict/);
    }
  });

  const overBudgetCases: Array<[string, string]> = [
    ["250 rules", Array.from({ length: 250 }, (_, i) => `- rule ${i} [[topic-${i}]]\n`).join("")],
    ["201 lines", Array.from({ length: 201 }, (_, i) => `line ${i}\n`).join("")],
    ["25601 bytes", "x".repeat(25601)],
    ["201 multibyte lines", `${"详细规则 ".repeat(40)}\n`.repeat(201)],
  ];

  for (const [label, overBudget] of overBudgetCases) {
    it(`never silently truncates over-budget MEMORY.md (${label})`, (t) => {
      const cm = makeContext(makeTempDir(t));
      writeFileSync(cm.store.memoryPath, overBudget, "utf8");

      const expectedUsage = cm.measure(overBudget);
      assert.equal(expectedUsage.within_budget, false);

      for (const loadStrict of [() => cm.load(), () => cm.load(true)]) {
        assert.throws(
          loadStrict,
          (err: unknown) => {
            assert.ok(err instanceof BudgetExceededError);
            assert.deepEqual(err.usage, expectedUsage);
            return true;
          },
        );
      }

      const loaded = cm.load(false);
      assert.equal(loaded, overBudget);
      assert.equal(Buffer.byteLength(loaded, "utf8"), Buffer.byteLength(overBudget, "utf8"));
      assert.ok(loaded.endsWith(overBudget.slice(-20)));
    });
  }
});

describe("ContextManager.write", () => {
  it("accepts exact boundaries and round-trips byte-for-byte", (t) => {
    const cm = makeContext(makeTempDir(t));
    const accepted = [
      "",
      "a\n",
      Array.from({ length: 200 }, (_, i) => `line ${i}\n`).join(""),
      "🚀".repeat(6400),
      `${"a".repeat(127)}\n`.repeat(200),
      "# Memory Index\r\n- [[mt-moon]]\r\n",
    ];

    for (const text of accepted) {
      assert.equal(cm.measure(text).within_budget, true);
      assert.equal(cm.write(text), undefined);
      assert.equal(cm.load(), text);
      assert.deepEqual(readFileSync(cm.store.memoryPath), Buffer.from(text, "utf8"));
    }
  });

  it("rejects over-budget content before atomic write, leaving existing file inode, mtime, and bytes untouched", (t) => {
    const cm = makeContext(makeTempDir(t));
    const original = "# Memory Index\n- [[old]]\n";
    cm.write(original);
    const beforeBytes = readFileSync(cm.store.memoryPath);
    const beforeStat = statSync(cm.store.memoryPath);

    for (const overBudget of ["x\n".repeat(201), "🚀".repeat(6400) + "a"]) {
      assert.throws(() => cm.write(overBudget), BudgetExceededError);
      assert.deepEqual(readFileSync(cm.store.memoryPath), beforeBytes);
      const afterStat = statSync(cm.store.memoryPath);
      assert.equal(afterStat.ino, beforeStat.ino);
      assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
      assert.deepEqual(
        readdirSync(cm.store.memDir).filter((name) => name.endsWith(".tmp")),
        [],
      );
    }
  });

  it("does not create a missing MEMORY.md when rejecting an over-budget write", (t) => {
    const cm = makeContext(makeTempDir(t));
    unlinkSync(cm.store.memoryPath);

    assert.throws(() => cm.write("a".repeat(25601)), BudgetExceededError);
    assert.equal(existsSync(cm.store.memoryPath), false);
    assert.deepEqual(
      readdirSync(cm.store.memDir).filter((name) => name.endsWith(".tmp")),
      [],
    );
  });
});

describe("Wiki link extraction and brokenLinks", () => {
  const linkCases: Array<[string, string[]]> = [
    ["", []],
    ["plain text and [markdown](https://example.com)", []],
    ["[[mt-moon]]", ["mt-moon"]],
    ["[[mt-moon|Mt. Moon]]", ["mt-moon"]],
    ["[[mt-moon|]]", ["mt-moon"]],
    ["[[mt-moon|alias|with|pipes]]", ["mt-moon"]],
    ["[[ mt-moon | Mt. Moon ]]", ["mt-moon"]],
    ["- [[a]]\n- [[b|Bee]]\n- [[a]]", ["a", "b", "a"]],
    ["[[]] [[|empty]] [[unclosed [[ok]]", ["ok"]],
    ["[[multi\nline]] and [[multi\r\nline|label]]", []],
    ["[[   ]] [[ok]]", ["ok"]],
    ["[[a1]] [[a-b-2|Label 🚀]] [[中文]]", ["a1", "a-b-2", "中文"]],
    ["[[\u0085mt-moon\u00a0|Label]] [[\u001cfoo\u001f]]", ["mt-moon", "foo"]],
    ["[[\uFEFFbom]]", ["\uFEFFbom"]],
  ];

  for (const [text, expected] of linkCases) {
    it(`extracts links from ${JSON.stringify(text)}`, (t) => {
      const cm = makeContext(makeTempDir(t));
      assert.deepEqual(extractLinks(text), expected);
      assert.deepEqual(cm.extractLinks(text), expected);
      assert.deepEqual(ContextManager.extractLinks(text), expected);
    });
  }

  it("keeps WIKI_LINK_RE reusable across matchAll, test/exec-free replace, and repeated calls", () => {
    const text = "[[old-a|Label A]] and [[old-b]] and [[old-a]]";
    assert.deepEqual(extractLinks(text), ["old-a", "old-b", "old-a"]);
    assert.equal(WIKI_LINK_RE.lastIndex, 0);

    const rewritten = text.replace(WIKI_LINK_RE, (match, rawTarget: string) => {
      const labelPart = match.slice(2 + rawTarget.length, -2);
      return `[[new-${rawTarget}${labelPart}]]`;
    });
    assert.equal(rewritten, "[[new-old-a|Label A]] and [[new-old-b]] and [[new-old-a]]");
    assert.deepEqual(extractLinks(text), ["old-a", "old-b", "old-a"]);
    assert.equal(WIKI_LINK_RE.lastIndex, 0);
  });

  it("checks existing wiki files and rejects unsafe or non-file targets", (t) => {
    const store = new MemStore(makeTempDir(t));
    const cm = new ContextManager(store);
    writeFileSync(path.join(store.wikiDir, "mt-moon.md"), "# Mt. Moon\n", "utf8");
    writeFileSync(path.join(store.wikiDir, "index.md"), "# Wiki\n", "utf8");
    mkdirSync(path.join(store.wikiDir, "dir-page.md"));
    writeFileSync(path.join(store.memDir, "escape.md"), "outside wiki\n", "utf8");

    const memoryMd = [
      "# Memory Index",
      "- [[mt-moon]]",
      "- [[mt-moon|Mt. Moon]]",
      "- [[index]]",
      "- [[missing]]",
      "- [[missing|Missing Again]]",
      "- [[zeta]]",
      "- [[../escape]]",
      "- [[Bad_Slug]]",
      "- [[foo_bar]]",
      "- [[dir-page]]",
      "",
    ].join("\n");
    cm.write(memoryMd);

    assert.deepEqual(cm.brokenLinks(), [
      "../escape",
      "Bad_Slug",
      "dir-page",
      "foo_bar",
      "missing",
      "zeta",
    ]);

    unlinkSync(path.join(store.wikiDir, "mt-moon.md"));
    assert.deepEqual(cm.brokenLinks(), [
      "../escape",
      "Bad_Slug",
      "dir-page",
      "foo_bar",
      "missing",
      "mt-moon",
      "zeta",
    ]);
  });

  it("handles fresh store and explicit text without reading on-disk MEMORY.md", (t) => {
    const store = new MemStore(makeTempDir(t));
    const cm = new ContextManager(store);

    assert.deepEqual(cm.brokenLinks(), []);
    assert.deepEqual(cm.brokenLinks("[[a]] [[b|Bee]] [[a]]"), ["a", "b"]);

    writeFileSync(path.join(store.wikiDir, "a.md"), "# A\n", "utf8");
    assert.deepEqual(cm.brokenLinks("[[a]] [[b|Bee]]"), ["b"]);

    cm.write("# Memory Index\n- [[missing-on-disk]]\n");
    assert.deepEqual(cm.brokenLinks(), ["missing-on-disk"]);
    assert.deepEqual(cm.brokenLinks("[[a]]"), []);
    assert.equal(cm.load(), "# Memory Index\n- [[missing-on-disk]]\n");
  });

  it("checks broken links even when on-disk MEMORY.md is over budget", (t) => {
    const store = new MemStore(makeTempDir(t));
    const cm = new ContextManager(store);
    writeFileSync(path.join(store.wikiDir, "exists.md"), "# Exists\n", "utf8");
    writeFileSync(cm.store.memoryPath, "[[exists]] [[missing]]\n".repeat(201), "utf8");

    assert.deepEqual(cm.brokenLinks(), ["missing"]);
  });

  it("sorts broken link targets by Unicode code point like Python sorted()", (t) => {
    const cm = makeContext(makeTempDir(t));
    assert.deepEqual(cm.brokenLinks("[[\u{10000}]] [[\uFFFD]] [[z]] [[a]]"), [
      "a",
      "z",
      "\uFFFD",
      "\u{10000}",
    ]);
  });
});

describe("Python parity", () => {
  it("matches Python ContextManager measure, count_lines, extract_links, broken_links, and validate errors", (t) => {
    const python = resolvePython();
    const root = makeTempDir(t);
    const store = new MemStore(root);
    const cm = new ContextManager(store);

    writeFileSync(path.join(store.wikiDir, "mt-moon.md"), "# Mt. Moon\n", "utf8");
    writeFileSync(path.join(store.wikiDir, "index.md"), "# Wiki\n", "utf8");
    mkdirSync(path.join(store.wikiDir, "dir-page.md"));

    const samples = [
      "",
      "a",
      "a\n",
      "\r\n",
      "# Memory Index\r\n- [[mt-moon|月见山]] 🚀\r\n",
      "你".repeat(8533) + "a",
      "你".repeat(8533) + "ab",
      "🚀".repeat(6400),
      "🚀".repeat(6400) + "a",
      `${"a".repeat(127)}\n`.repeat(200),
      "x\n".repeat(201),
      `${"x".repeat(150)}\n`.repeat(201),
      "- [[mt-moon]]\n- [[missing]]\n- [[../escape]]\n- [[dir-page]]\n- [[\u00a0mt-moon\u00a0]]\n- [[中文]]\n",
      "[[]] [[|empty]] [[unclosed [[ok]] [[multi\nline]] [[a-b-2|Label 🚀]]",
    ];

    const script = [
      "import json, os, sys",
      "from mem.store import MemStore",
      "from mem.context import ContextManager, BudgetExceededError, count_lines, extract_links",
      "root = os.environ['MEM_TEST_ROOT']",
      "cm = ContextManager(MemStore(root))",
      "samples = json.load(sys.stdin)",
      "out = []",
      "for text in samples:",
      "    usage = cm.measure(text)",
      "    try:",
      "        cm.validate(text)",
      "        err = None",
      "    except BudgetExceededError as exc:",
      "        err = str(exc)",
      "    out.append({",
      "        'count_lines': count_lines(text),",
      "        'usage': usage.to_dict(),",
      "        'links': extract_links(text),",
      "        'error': err,",
      "        'broken': cm.broken_links(text),",
      "    })",
      "print(json.dumps(out, ensure_ascii=False))",
    ].join("\n");

    const proc = spawnSync(python, ["-c", script], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        PYTHONPATH: path.join(REPO_ROOT, "python", "src"),
        MEM_TEST_ROOT: root,
      },
      input: JSON.stringify(samples),
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    assert.equal(proc.status, 0, proc.stderr || proc.error?.message);

    const pyResults = JSON.parse(proc.stdout) as Array<{
      count_lines: number;
      usage: BudgetUsage;
      links: string[];
      error: string | null;
      broken: string[];
    }>;

    assert.equal(pyResults.length, samples.length);
    for (let i = 0; i < samples.length; i += 1) {
      const text = samples[i] ?? "";
      const expected = pyResults[i];
      assert.ok(expected);
      assert.equal(countLines(text), expected.count_lines, `countLines sample ${i}`);
      assert.deepEqual(cm.measure(text), expected.usage, `measure sample ${i}`);
      assert.deepEqual(extractLinks(text), expected.links, `extractLinks sample ${i}`);
      assert.deepEqual(cm.brokenLinks(text), expected.broken, `brokenLinks sample ${i}`);
      if (expected.error === null) {
        assert.doesNotThrow(() => cm.validate(text), `validate sample ${i}`);
      } else {
        assert.throws(
          () => cm.validate(text),
          (err: unknown) => {
            assert.ok(err instanceof BudgetExceededError);
            assert.equal(err.message, expected.error);
            assert.deepEqual(err.usage, expected.usage);
            return true;
          },
          `validate sample ${i}`,
        );
      }
    }
  });
});
