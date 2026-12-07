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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, type TestContext } from "node:test";

import { DEFAULT_CONFIG } from "../../src/config.js";
import { BudgetExceededError, ContextManager, WIKI_LINK_RE } from "../../src/context.js";
import { nowIso, type WikiPage } from "../../src/models.js";
import { NoteStore } from "../../src/notes.js";
import { MemStore, atomicWriteText } from "../../src/store.js";
import { TranscriptStore } from "../../src/transcripts.js";
import {
  BORGES_MIN_SOURCE_CHARS,
  INDEX_FILENAME,
  INDEX_SLUG,
  WIKI_SUFFIX,
  WikiError,
  WikiNotFoundError,
  WikiStore,
  rewriteWikiLinks,
  summarizeBody,
  type BloatCheck,
} from "../../src/wiki.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

function makeTempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "mem-wiki-test-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeWiki(root: string): WikiStore {
  return new WikiStore(new MemStore(root));
}

function readIndex(store: MemStore): string {
  return readFileSync(path.join(store.wikiDir, INDEX_FILENAME), "utf8");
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
      ["-c", "import sys; assert sys.version_info >= (3, 11); import mem.wiki"],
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
  throw new Error("No Python >= 3.11 interpreter could import mem.wiki");
}

function runPython<T>(python: string, root: string, script: string): T {
  const proc = spawnSync(python, ["-c", script], {
    cwd: REPO_ROOT,
    env: { ...process.env, PYTHONPATH: path.join(REPO_ROOT, "python", "src"), MEM_TEST_ROOT: root },
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(proc.status, 0, proc.stderr);
  return JSON.parse(proc.stdout) as T;
}

describe("constants and summarizeBody", () => {
  it("exports Python-compatible wiki constants", () => {
    assert.equal(INDEX_SLUG, "index");
    assert.equal(INDEX_FILENAME, "index.md");
    assert.equal(WIKI_SUFFIX, ".md");
    assert.equal(BORGES_MIN_SOURCE_CHARS, 1000);
  });

  const cases: Array<[string, string]> = [
    ["", ""],
    ["\n\n   \n", ""],
    ["# Heading\n\n  First paragraph.  \nSecond line.", "First paragraph."],
    ["## Sub\r\n### Sub2\r\nOnly line\r\n", "Only line"],
    ["# Only heading\n\n## Another\n", ""],
    ["    indented code\n# Heading", "indented code"],
    ["中文摘要\n# 标题\n第二行", "中文摘要"],
    ["\u0085\u001c\u3000Unicode summary\u00a0\n# Heading", "Unicode summary"],
  ];

  for (const [body, expected] of cases) {
    it(`summarizes ${JSON.stringify(body)} as ${JSON.stringify(expected)}`, () => {
      assert.equal(summarizeBody(body), expected);
    });
  }

  it("rejects non-string bodies", () => {
    for (const bad of [null, undefined, 123, true, ["text"], {}, Buffer.from("x")]) {
      assert.throws(() => summarizeBody(bad as string), WikiError);
      assert.throws(() => summarizeBody(bad as string), /body/);
    }
  });
});

describe("WikiStore CRUD and index sync", () => {
  it("requires a MemStore instance", () => {
    assert.throws(() => new WikiStore({} as MemStore), WikiError);
    assert.throws(() => new WikiStore(null as unknown as MemStore), WikiError);
  });

  it("upsert creates a page with frontmatter and provenance, and syncs index.md", (t) => {
    const store = new MemStore(makeTempDir(t));
    const wiki = new WikiStore(store);

    const page = wiki.upsert({
      slug: "mt-moon",
      title: "Mt. Moon",
      body: "# Mt. Moon\n\nThe PokeCenter is at the WEST entrance.",
      sourceNotes: ["note-20261203-abcdef"],
      sourceEvents: ["sess-1:evt_000001", "sess-1:evt_000002"],
    });

    assert.equal(page.slug, "mt-moon");
    assert.equal(page.title, "Mt. Moon");
    assert.equal(page.body, "# Mt. Moon\n\nThe PokeCenter is at the WEST entrance.");
    assert.deepEqual(page.source_notes, ["note-20261203-abcdef"]);
    assert.deepEqual(page.source_events, ["sess-1:evt_000001", "sess-1:evt_000002"]);
    assert.match(page.updated_at, /Z$/);

    const raw = readFileSync(path.join(store.wikiDir, "mt-moon.md"), "utf8");
    assert.ok(raw.startsWith("---\nslug: mt-moon\ntitle: Mt. Moon\nupdated_at: "));
    assert.ok(raw.includes("source_notes: [note-20261203-abcdef]\n"));
    assert.ok(raw.includes("source_events: [sess-1:evt_000001, sess-1:evt_000002]\n"));
    assert.ok(raw.endsWith("# Mt. Moon\n\nThe PokeCenter is at the WEST entrance.\n"));

    assert.deepEqual(wiki.get("mt-moon"), page);
    assert.deepEqual(wiki.list(), [page]);
    assert.equal(
      readIndex(store),
      "# Wiki Index\n\n- [[mt-moon|Mt. Moon]] — The PokeCenter is at the WEST entrance. (outbound links: 0)\n",
    );
  });

  it("upsert replaces an existing page, refreshes updated_at, and resets omitted provenance", (t) => {
    const store = new MemStore(makeTempDir(t));
    const wiki = new WikiStore(store);

    const first = wiki.upsert({
      slug: "mt-moon",
      title: "Mt. Moon",
      body: "East entrance (wrong).",
      sourceNotes: ["note-20261203-000001"],
      sourceEvents: ["sess-1:evt_000001"],
    });
    const second = wiki.upsert({
      slug: "mt-moon",
      title: "Mt. Moon Route",
      body: "West entrance (verified).",
    });

    assert.ok(second.updated_at > first.updated_at);
    assert.equal(second.title, "Mt. Moon Route");
    assert.equal(second.body, "West entrance (verified).");
    assert.deepEqual(second.source_notes, []);
    assert.deepEqual(second.source_events, []);
    assert.deepEqual(wiki.get("mt-moon"), second);
    assert.deepEqual(wiki.list(), [second]);
    assert.deepEqual(readdirSync(store.wikiDir).sort(), ["index.md", "mt-moon.md"]);
  });

  it("upsert accepts generators and Sets, and quotes Unicode metadata like Python", (t) => {
    const wiki = makeWiki(makeTempDir(t));
    function* noteIds(): Generator<string> {
      yield "note-20261203-000000";
      yield "note-20261203-000001";
    }

    const page = wiki.upsert({
      slug: "rules-db",
      title: '数据库规则: "west"',
      body: "中文正文\n\nSee [[mt-moon|月见山]].",
      sourceNotes: noteIds(),
      sourceEvents: new Set(["sess-1:evt_000001", "sess-1:evt_000003"]),
    });

    assert.deepEqual(page.source_notes, ["note-20261203-000000", "note-20261203-000001"]);
    assert.deepEqual(page.source_events, ["sess-1:evt_000001", "sess-1:evt_000003"]);
    assert.deepEqual(wiki.get("rules-db"), page);
    assert.equal(wiki.get("rules-db").title, '数据库规则: "west"');
    const raw = readFileSync(wiki.pagePath("rules-db"), "utf8");
    assert.ok(raw.includes('title: "数据库规则: \\"west\\""\n'));
  });

  const verbatimBodies = [
    "",
    "a\r\nb",
    "line1\r\nline2\rline3\nline4",
    "中文\r\n第二行\r第三行",
    "    def foo():\n        return 1\n\nExplanation.",
    "\n\nleading and trailing blank lines\n\n",
  ];

  for (const body of verbatimBodies) {
    it(`round-trips body ${JSON.stringify(body)} verbatim`, (t) => {
      const store = new MemStore(makeTempDir(t));
      const wiki = new WikiStore(store);

      const page = wiki.upsert({ slug: "formatting", title: "Formatting", body });

      assert.equal(page.body, body.replace(/^\n+|\n+$/g, ""));
      assert.deepEqual(wiki.get("formatting"), page);
      assert.deepEqual(wiki.list(), [page]);
      const rawBytes = readFileSync(path.join(store.wikiDir, "formatting.md"));
      if (page.body) {
        assert.ok(rawBytes.includes(Buffer.from(page.body, "utf8")));
      }
    });
  }

  it("get on a missing page throws WikiNotFoundError", (t) => {
    const wiki = makeWiki(makeTempDir(t));
    assert.throws(
      () => wiki.get("missing"),
      (err: unknown) => {
        assert.ok(err instanceof WikiNotFoundError);
        assert.ok(err instanceof WikiError);
        assert.match(err.message, /missing/);
        return true;
      },
    );
  });

  it("delete removes a page, refreshes index.md, and throws when missing", (t) => {
    const store = new MemStore(makeTempDir(t));
    const wiki = new WikiStore(store);
    wiki.upsert({ slug: "alpha", title: "Alpha", body: "First page." });
    const beta = wiki.upsert({ slug: "beta", title: "Beta", body: "Second page." });

    assert.equal(wiki.delete("alpha"), undefined);

    assert.deepEqual(wiki.list(), [beta]);
    assert.throws(() => wiki.get("alpha"), WikiNotFoundError);
    assert.ok(!readIndex(store).includes("[[alpha|"));
    assert.ok(readIndex(store).includes("[[beta|Beta]]"));
    assert.throws(() => wiki.delete("alpha"), WikiNotFoundError);
  });

  it("list sorts by slug code point and ignores directories, non-md files, dotfiles, and symlinks", (t) => {
    const store = new MemStore(makeTempDir(t));
    const wiki = new WikiStore(store);
    for (const slug of ["zeta", "b", "a-b", "alpha-2", "a"]) {
      wiki.upsert({ slug, title: slug.toUpperCase(), body: `Body of ${slug}.` });
    }

    mkdirSync(path.join(store.wikiDir, "nested.md"));
    writeFileSync(path.join(store.wikiDir, "scratch.txt"), "ignore", "utf8");
    writeFileSync(path.join(store.wikiDir, ".hidden.md"), "ignore", "utf8");
    symlinkSync(path.join(store.wikiDir, "b.md"), path.join(store.wikiDir, "alias.md"));

    assert.deepEqual(
      wiki.list().map((page) => page.slug),
      ["a", "a-b", "alpha-2", "b", "zeta"],
    );
    const index = readIndex(store);
    assert.ok(!index.includes("[[nested|"));
    assert.ok(!index.includes("[[alias|"));
    assert.ok(!index.includes("[[.hidden|"));
  });

  it("rebuildIndex on an empty store writes the placeholder index", (t) => {
    const store = new MemStore(makeTempDir(t));
    const wiki = new WikiStore(store);

    const text = wiki.rebuildIndex();

    assert.equal(text, "# Wiki Index\n\n_No wiki pages yet._\n");
    assert.ok(!text.includes("[["));
    assert.equal(readIndex(store), text);
    assert.deepEqual(wiki.list(), []);
  });

  it("upsert and delete keep index.md sorted with summaries and outbound link counts", (t) => {
    const store = new MemStore(makeTempDir(t));
    const wiki = new WikiStore(store);

    wiki.upsert({ slug: "zeta", title: "Zeta", body: "Zeta summary.\nSee [[alpha]]." });
    wiki.upsert({
      slug: "alpha",
      title: "Alpha",
      body: "# Alpha\n\n## Details\n\nFirst real line with [[beta]] and [[zeta|Z]].\nSecond [[beta]].",
    });
    wiki.upsert({ slug: "beta", title: "Beta", body: "# Beta\n\n" });

    const index = readIndex(store);
    assert.equal(
      index,
      "# Wiki Index\n" +
        "\n" +
        "- [[alpha|Alpha]] — First real line with [[beta]] and [[zeta|Z]]. (outbound links: 3)\n" +
        "- [[beta|Beta]] (outbound links: 0)\n" +
        "- [[zeta|Zeta]] — Zeta summary. (outbound links: 1)\n",
    );
    assert.equal(wiki.rebuildIndex(), index);

    wiki.upsert({ slug: "alpha", title: "Alpha", body: "Updated summary with no links." });
    const updated = readIndex(store);
    assert.ok(updated.includes("- [[alpha|Alpha]] — Updated summary with no links. (outbound links: 0)\n"));

    wiki.delete("zeta");
    const afterDelete = readIndex(store);
    assert.ok(!afterDelete.includes("[[zeta|"));
    assert.ok(afterDelete.indexOf("[[alpha|") < afterDelete.indexOf("[[beta|"));
  });
});

describe("WikiStore batch index rebuilds", () => {
  it("upsert with rebuildIndex: false defers index.md and matches sequential upserts after one rebuildIndex()", (t) => {
    const specs = [
      { slug: "zeta", title: "Zeta", body: "Zeta summary.\nSee [[alpha]]." },
      {
        slug: "alpha",
        title: "Alpha",
        body: "# Alpha\n\nFirst line with [[beta]] and [[zeta|Z]].\nSecond [[beta]].",
      },
      { slug: "beta", title: "Beta", body: "# Beta\n\n" },
    ];

    const sequentialStore = new MemStore(makeTempDir(t));
    const sequentialWiki = new WikiStore(sequentialStore);
    for (const spec of specs) {
      sequentialWiki.upsert(spec);
    }
    const sequentialIndex = readIndex(sequentialStore);

    const batchStore = new MemStore(makeTempDir(t));
    const batchWiki = new WikiStore(batchStore);
    const rebuildSpy = t.mock.method(WikiStore.prototype, "rebuildIndex");

    for (const spec of specs) {
      batchWiki.upsert({ ...spec, rebuildIndex: false });
    }

    assert.equal(rebuildSpy.mock.callCount(), 0);
    assert.equal(existsSync(path.join(batchStore.wikiDir, INDEX_FILENAME)), false);
    assert.deepEqual(
      readdirSync(batchStore.wikiDir).sort(),
      ["alpha.md", "beta.md", "zeta.md"],
    );

    batchWiki.rebuildIndex();
    assert.equal(rebuildSpy.mock.callCount(), 1);
    assert.equal(readIndex(batchStore), sequentialIndex);

    rebuildSpy.mock.resetCalls();
    batchWiki.upsert({
      slug: "alpha",
      title: "Alpha",
      body: "Updated alpha summary.",
      rebuildIndex: false,
    });
    assert.equal(rebuildSpy.mock.callCount(), 0);
    assert.equal(readIndex(batchStore), sequentialIndex);

    batchWiki.rebuildIndex();
    assert.equal(rebuildSpy.mock.callCount(), 1);
    assert.ok(
      readIndex(batchStore).includes("- [[alpha|Alpha]] — Updated alpha summary. (outbound links: 0)\n"),
    );
  });

  it("upsert defaults rebuildIndex to true and rejects non-boolean rebuildIndex before writing", (t) => {
    const store = new MemStore(makeTempDir(t));
    const wiki = new WikiStore(store);
    const rebuildSpy = t.mock.method(WikiStore.prototype, "rebuildIndex");

    const original = wiki.upsert({ slug: "safe", title: "Safe", body: "Original body." });
    assert.equal(rebuildSpy.mock.callCount(), 1);

    wiki.upsert({ slug: "safe", title: "Safe", body: "Explicit true.", rebuildIndex: true });
    assert.equal(rebuildSpy.mock.callCount(), 2);
    const indexBefore = readIndex(store);
    const pageBefore = readFileSync(wiki.pagePath("safe"));

    for (const bad of ["false", 0, 1, null, {}]) {
      assert.throws(
        () => wiki.upsert({ slug: "safe", title: "Safe", body: "Nope.", rebuildIndex: bad as never }),
        (err: unknown) => {
          assert.ok(err instanceof WikiError);
          assert.match(err.message, /rebuildIndex/);
          return true;
        },
      );
    }

    assert.equal(rebuildSpy.mock.callCount(), 2);
    assert.equal(readIndex(store), indexBefore);
    assert.deepEqual(readFileSync(wiki.pagePath("safe")), pageBefore);
    assert.equal(wiki.get("safe").body, "Explicit true.");
    assert.equal(original.slug, "safe");
  });
});

describe("WikiStore validation and corruption guards", () => {
  const badSlugs: unknown[] = [
    "index",
    "Index",
    "INDEX",
    "Upper",
    "has_underscore",
    "foo_bar",
    "..",
    ".",
    "../escape",
    "a/b",
    "a\\b",
    "",
    "-lead",
    "has space",
    "中文",
    "a\nb",
    null,
    undefined,
    123,
  ];

  for (const badSlug of badSlugs) {
    it(`rejects invalid or reserved slug ${JSON.stringify(badSlug)} across all entry points`, (t) => {
      const store = new MemStore(makeTempDir(t));
      const wiki = new WikiStore(store);

      assert.throws(() => wiki.upsert({ slug: badSlug as string, title: "Title", body: "Body" }), WikiError);
      assert.throws(() => wiki.get(badSlug as string), WikiError);
      assert.throws(() => wiki.delete(badSlug as string), WikiError);
      assert.throws(() => wiki.pagePath(badSlug as string), WikiError);

      assert.deepEqual(wiki.list(), []);
      assert.equal(existsSync(path.join(store.wikiDir, "index.md")), false);
    });
  }

  it("rejects a reserved index.md page even when it exists on disk", (t) => {
    const store = new MemStore(makeTempDir(t));
    const wiki = new WikiStore(store);
    wiki.rebuildIndex();
    assert.throws(() => wiki.get("index"), /Reserved wiki slug/);
    assert.throws(() => wiki.delete("index"), /Reserved wiki slug/);
  });

  const badFields: Array<[string, unknown]> = [
    ["title", ""],
    ["title", "   "],
    ["title", "multi\nline"],
    ["title", "multi\rline"],
    ["title", null],
    ["title", 123],
    ["body", null],
    ["body", 123],
    ["body", ["text"]],
    ["body", "\uD800"],
    ["sourceNotes", "note-20261203-abcdef"],
    ["sourceNotes", ["ok", ""]],
    ["sourceNotes", ["ok", "  "]],
    ["sourceNotes", [123]],
    ["sourceNotes", { a: 1 }],
    ["sourceNotes", new Map([["a", "b"]])],
    ["sourceNotes", Buffer.from("abc")],
    ["sourceNotes", null],
    ["sourceEvents", "sess:evt_000001"],
    ["sourceEvents", ["sess:evt_000001", "  "]],
  ];

  for (const [field, badValue] of badFields) {
    it(`upsert rejects invalid ${field}=${JSON.stringify(badValue)} without touching disk`, (t) => {
      const store = new MemStore(makeTempDir(t));
      const wiki = new WikiStore(store);
      const original = wiki.upsert({
        slug: "safe",
        title: "Safe",
        body: "Original body.",
        sourceNotes: ["note-20261203-000001"],
      });
      const indexBefore = readIndex(store);
      const pageBefore = readFileSync(wiki.pagePath("safe"));

      const options: Record<string, unknown> = {
        slug: "safe",
        title: "Safe",
        body: "New body.",
        sourceNotes: [],
        sourceEvents: [],
      };
      options[field] = badValue;

      assert.throws(() => wiki.upsert(options as never), WikiError);

      assert.deepEqual(wiki.get("safe"), original);
      assert.deepEqual(readFileSync(wiki.pagePath("safe")), pageBefore);
      assert.equal(readIndex(store), indexBefore);
      assert.deepEqual(readdirSync(store.wikiDir).sort(), ["index.md", "safe.md"]);
    });
  }

  it("rejects corrupt frontmatter, slug mismatches, and invalid UTF-8 on read", (t) => {
    const store = new MemStore(makeTempDir(t));
    const wiki = new WikiStore(store);
    const filePath = path.join(store.wikiDir, "broken.md");

    atomicWriteText(filePath, "No frontmatter here.\n");
    assert.throws(() => wiki.get("broken"), /frontmatter/);

    atomicWriteText(
      filePath,
      "---\nslug: other\ntitle: Broken\nupdated_at: 2026-12-03T00:00:00Z\n---\nBody\n",
    );
    assert.throws(() => wiki.get("broken"), /mismatch/);

    atomicWriteText(filePath, "---\nslug: broken\ntitle: Broken\n---\nBody\n");
    assert.throws(() => wiki.get("broken"), /updated_at/);

    atomicWriteText(
      filePath,
      "---\nslug: broken\ntitle: Broken\nupdated_at: 2026-12-03T00:00:00Z\nextra: 1\n---\nBody\n",
    );
    assert.throws(() => wiki.get("broken"), /unknown/);

    atomicWriteText(
      filePath,
      '---\nslug: broken\ntitle: "line1\\nline2"\nupdated_at: 2026-12-03T00:00:00Z\n---\nBody\n',
    );
    assert.throws(() => wiki.get("broken"), /single-line/);

    atomicWriteText(
      filePath,
      "---\nslug: broken\ntitle: Broken\nupdated_at: 2026-12-03T00:00:00Z\nsource_notes: bad\n---\nBody\n",
    );
    assert.throws(() => wiki.get("broken"), /source_notes/);

    writeFileSync(filePath, Buffer.from([0xff, 0xfe]));
    assert.throws(() => wiki.get("broken"), /UTF-8/);
    assert.throws(() => wiki.list(), /UTF-8/);
  });

  it("list rejects non-slug markdown filenames in wiki/", (t) => {
    const store = new MemStore(makeTempDir(t));
    const wiki = new WikiStore(store);
    writeFileSync(path.join(store.wikiDir, "Bad_Name.md"), "# Bad\n", "utf8");
    assert.throws(() => wiki.list(), WikiError);
  });

  it("refuses symlinked wiki pages on get, upsert, and delete without touching the target", (t) => {
    const root = makeTempDir(t);
    const store = new MemStore(root);
    const wiki = new WikiStore(store);
    const outside = path.join(root, "outside.md");
    writeFileSync(outside, "outside", "utf8");
    symlinkSync(outside, path.join(store.wikiDir, "linked.md"));

    assert.throws(() => wiki.get("linked"), /symlink/);
    assert.throws(() => wiki.upsert({ slug: "linked", title: "Linked", body: "Body" }), /symlink/);
    assert.throws(() => wiki.delete("linked"), /symlink/);
    assert.equal(readFileSync(outside, "utf8"), "outside");
    assert.deepEqual(wiki.list(), []);
  });
});

describe("WikiStore graph and danglingLinks", () => {
  it("returns sorted unique nodes, existing edges (including self-loops), and dangling links", (t) => {
    const wiki = makeWiki(makeTempDir(t));
    wiki.upsert({
      slug: "alpha",
      title: "Alpha",
      body: "See [[beta]], [[beta|Beta again]], [[gamma]], [[missing]], [[missing|Lost]], [[Bad_Slug]], [[index]], and [[../escape]].",
    });
    wiki.upsert({ slug: "beta", title: "Beta", body: "Back to [[alpha]] and [[beta]]." });
    wiki.upsert({ slug: "gamma", title: "Gamma", body: "No links here." });

    assert.deepEqual(wiki.graph(), {
      nodes: [
        { slug: "alpha", title: "Alpha" },
        { slug: "beta", title: "Beta" },
        { slug: "gamma", title: "Gamma" },
      ],
      edges: [
        { source: "alpha", target: "beta" },
        { source: "alpha", target: "gamma" },
        { source: "beta", target: "alpha" },
        { source: "beta", target: "beta" },
      ],
    });
    assert.deepEqual(wiki.danglingLinks(), [
      { source: "alpha", target: "../escape" },
      { source: "alpha", target: "Bad_Slug" },
      { source: "alpha", target: "missing" },
    ]);
  });

  it("returns empty graph and dangling links on a fresh store", (t) => {
    const wiki = makeWiki(makeTempDir(t));
    assert.deepEqual(wiki.graph(), { nodes: [], edges: [] });
    assert.deepEqual(wiki.danglingLinks(), []);
  });

  it("turns inbound links into dangling links when a target page is deleted", (t) => {
    const wiki = makeWiki(makeTempDir(t));
    wiki.upsert({ slug: "alpha", title: "Alpha", body: "See [[beta|Beta]]." });
    wiki.upsert({ slug: "beta", title: "Beta", body: "Exists." });

    assert.deepEqual(wiki.danglingLinks(), []);
    wiki.delete("beta");
    assert.deepEqual(wiki.danglingLinks(), [{ source: "alpha", target: "beta" }]);
    assert.deepEqual(wiki.graph(), {
      nodes: [{ slug: "alpha", title: "Alpha" }],
      edges: [],
    });
  });

  it("sorts edges and dangling links by Unicode code point like Python", (t) => {
    const wiki = makeWiki(makeTempDir(t));
    wiki.upsert({
      slug: "a",
      title: "A",
      body: "[[\u{10000}]] [[\uFFFD]] [[z]] [[a-target]] [[\u{10000}]]",
    });
    assert.deepEqual(
      wiki.danglingLinks().map((link) => link.target),
      ["a-target", "z", "\uFFFD", "\u{10000}"],
    );
  });
});

describe("WikiStore repairLinks", () => {
  it("rewrites Wiki pages and MEMORY.md preserving labels verbatim and returns the replacement count", (t) => {
    const store = new MemStore(makeTempDir(t));
    const wiki = new WikiStore(store);
    const cm = new ContextManager(store);

    wiki.upsert({ slug: "target", title: "Target", body: "Exists." });
    wiki.upsert({
      slug: "page-a",
      title: "Page A",
      body: "See [[old]] and [[old|Old Label]] and [[old|a|b]] and [[old|]] and [[ target ]] and [[missing-other]].",
    });
    wiki.upsert({ slug: "page-b", title: "Page B", body: "Also [[old]] here." });
    cm.write("# Memory Index\n- [[old|Old Pointer]] — summary\n- [[target]]\n");
    const untouchedBefore = readFileSync(wiki.pagePath("target"));

    const count = wiki.repairLinks({ old: "target" });

    assert.equal(count, 6);
    assert.equal(
      wiki.get("page-a").body,
      "See [[target]] and [[target|Old Label]] and [[target|a|b]] and [[target|]] and [[ target ]] and [[missing-other]].",
    );
    assert.equal(wiki.get("page-b").body, "Also [[target]] here.");
    assert.equal(cm.load(), "# Memory Index\n- [[target|Old Pointer]] — summary\n- [[target]]\n");
    assert.deepEqual(wiki.danglingLinks(), [{ source: "page-a", target: "missing-other" }]);
    assert.deepEqual(readFileSync(wiki.pagePath("target")), untouchedBefore);

    const index = readIndex(store);
    assert.ok(!index.includes("[[old"));
    assert.ok(index.includes("- [[page-a|Page A]] — See [[target]] and [[target|Old Label]]"));
    assert.ok(index.includes("[[target]]"));
  });

  it("preserves whitespace-padded labels while replacing padded target slugs", (t) => {
    const store = new MemStore(makeTempDir(t));
    const wiki = new WikiStore(store);
    wiki.upsert({ slug: "page-a", title: "Page A", body: "[[ old | Padded Label ]] and [[\u00a0old\u0085|X]]" });

    assert.equal(wiki.repairLinks(new Map([["old", "new-target"]])), 2);
    assert.equal(wiki.get("page-a").body, "[[new-target| Padded Label ]] and [[new-target|X]]");
  });

  it("performs single-hop rewrites without rescanning replacement output", (t) => {
    const store = new MemStore(makeTempDir(t));
    const wiki = new WikiStore(store);
    wiki.upsert({ slug: "page-a", title: "Page A", body: "[[old]] then [[mid]]" });

    assert.equal(wiki.repairLinks({ old: "mid", mid: "new" }), 2);
    assert.equal(wiki.get("page-a").body, "[[mid]] then [[new]]");

    wiki.upsert({ slug: "page-b", title: "Page B", body: "[[old]] and [[exists]]" });
    wiki.upsert({ slug: "exists", title: "Exists", body: "Already here." });
    assert.equal(wiki.repairLinks({ old: "exists", exists: "other" }), 1);
    assert.equal(wiki.get("page-b").body, "[[exists]] and [[exists]]");
  });

  it("ignores valid and reserved targets and does not rewrite untouched pages", (t) => {
    const store = new MemStore(makeTempDir(t));
    const wiki = new WikiStore(store);
    const cm = new ContextManager(store);

    const page = wiki.upsert({ slug: "page-a", title: "Page A", body: "Valid [[target]] and [[index]]." });
    wiki.upsert({ slug: "target", title: "Target", body: "Exists." });
    cm.write("# Memory Index\n- [[target]]\n- [[index]]\n");
    const pageBefore = readFileSync(wiki.pagePath("page-a"));

    assert.equal(wiki.repairLinks({ target: "other", index: "other" }), 0);
    assert.deepEqual(wiki.get("page-a"), page);
    assert.deepEqual(readFileSync(wiki.pagePath("page-a")), pageBefore);
    assert.equal(cm.load(), "# Memory Index\n- [[target]]\n- [[index]]\n");
  });

  const badMappings: Array<[string, unknown]> = [
    ["invalid uppercase target", { old: "Bad" }],
    ["underscore target", { old: "has_underscore" }],
    ["dot target", { old: ".." }],
    ["reserved index target", { old: "index" }],
    ["empty target", { old: "" }],
    ["empty source", { "": "target" }],
    ["blank source", { "  ": "target" }],
    ["pipe in source", { "a|b": "target" }],
    ["closing bracket in source", { "a]b": "target" }],
    ["opening bracket in source", { "a[b": "target" }],
    ["newline in source", { "old\n": "target" }],
    ["null mapping", null],
    ["array mapping", [["old", "target"]]],
    ["Map with non-string key", new Map([[123, "target"]])],
    ["Map with non-string value", new Map([["old", 123]])],
  ];

  for (const [label, badMapping] of badMappings) {
    it(`rejects invalid mapping (${label}) atomically without touching disk`, (t) => {
      const store = new MemStore(makeTempDir(t));
      const wiki = new WikiStore(store);
      const cm = new ContextManager(store);
      wiki.upsert({ slug: "target", title: "Target", body: "Exists." });
      wiki.upsert({ slug: "page-a", title: "Page A", body: "See [[old]]." });
      cm.write("# Memory Index\n- [[old]]\n");

      const paths = [wiki.pagePath("page-a"), path.join(store.wikiDir, "index.md"), store.memoryPath];
      const before = paths.map((p) => readFileSync(p));

      assert.throws(() => wiki.repairLinks(badMapping as never), WikiError);

      for (let i = 0; i < paths.length; i += 1) {
        assert.deepEqual(readFileSync(paths[i]), before[i]);
      }
    });
  }

  it("does not treat Object.prototype properties as repair targets", (t) => {
    const store = new MemStore(makeTempDir(t));
    const wiki = new WikiStore(store);
    wiki.upsert({ slug: "page-a", title: "Page A", body: "[[toString]] and [[constructor]]" });
    assert.equal(wiki.repairLinks({ old: "target" }), 0);
    assert.equal(wiki.get("page-a").body, "[[toString]] and [[constructor]]");
  });

  it("rejects over-budget MEMORY.md rewrites before writing any page, index, or MEMORY.md", (t) => {
    const store = new MemStore(makeTempDir(t));
    const wiki = new WikiStore(store);
    const cm = new ContextManager(store);

    wiki.upsert({ slug: "page-a", title: "Page A", body: "See [[old]]." });
    const prefix = "# Memory Index\n- ";
    const suffix = "\n";
    const padding = "x".repeat(25600 - Buffer.byteLength(prefix) - "[[old]]".length - suffix.length);
    cm.write(`${prefix}[[old]]${padding}${suffix}`);
    assert.equal(cm.measure(cm.load()).bytes, 25600);

    const beforeMemory = readFileSync(store.memoryPath);
    const beforeMemoryStat = statSync(store.memoryPath);
    const beforePage = readFileSync(wiki.pagePath("page-a"));
    const beforeIndex = readIndex(store);

    assert.throws(
      () => wiki.repairLinks({ old: "much-longer-target" }),
      (err: unknown) => {
        assert.ok(err instanceof BudgetExceededError);
        assert.equal(err.usage.within_bytes, false);
        assert.equal(err.usage.bytes, 25615);
        return true;
      },
    );

    assert.deepEqual(readFileSync(store.memoryPath), beforeMemory);
    assert.equal(statSync(store.memoryPath).ino, beforeMemoryStat.ino);
    assert.deepEqual(readFileSync(wiki.pagePath("page-a")), beforePage);
    assert.equal(readIndex(store), beforeIndex);
    assert.deepEqual(
      readdirSync(store.wikiDir).filter((name) => name.endsWith(".tmp")),
      [],
    );
  });

  it("rejects repairs when on-disk MEMORY.md is already over the line budget", (t) => {
    const store = new MemStore(makeTempDir(t));
    const wiki = new WikiStore(store);
    wiki.upsert({ slug: "page-a", title: "Page A", body: "See [[old]]." });
    const overLines = `# Memory Index\n- [[old]]\n${"line\n".repeat(199)}`;
    writeFileSync(store.memoryPath, overLines, "utf8");
    const beforePage = readFileSync(wiki.pagePath("page-a"));

    assert.throws(() => wiki.repairLinks({ old: "new-target" }), BudgetExceededError);
    assert.equal(readFileSync(store.memoryPath, "utf8"), overLines);
    assert.deepEqual(readFileSync(wiki.pagePath("page-a")), beforePage);
  });

  it("rejects symlinked or invalid-UTF-8 MEMORY.md before writing any wiki page", (t) => {
    const root = makeTempDir(t);
    const store = new MemStore(root);
    const wiki = new WikiStore(store);
    wiki.upsert({ slug: "page-a", title: "Page A", body: "See [[old]]." });
    const beforePage = readFileSync(wiki.pagePath("page-a"));

    const outside = path.join(root, "outside-memory.md");
    writeFileSync(outside, "# Memory\n- [[old]]\n", "utf8");
    rmSync(store.memoryPath);
    symlinkSync(outside, store.memoryPath);
    assert.throws(() => wiki.repairLinks({ old: "target" }), /symlink/);
    assert.deepEqual(readFileSync(wiki.pagePath("page-a")), beforePage);
    assert.equal(readFileSync(outside, "utf8"), "# Memory\n- [[old]]\n");

    rmSync(store.memoryPath);
    writeFileSync(store.memoryPath, Buffer.from([0x23, 0x20, 0xff, 0xfe]));
    assert.throws(() => wiki.repairLinks({ old: "target" }), /UTF-8/);
    assert.deepEqual(readFileSync(wiki.pagePath("page-a")), beforePage);
  });

  it("exposes rewriteWikiLinks / WikiStore.rewriteBody for downstream pre-validation", () => {
    const [text, count] = rewriteWikiLinks("[[a|L]] [[b]] [[a]]", { a: "c" });
    assert.equal(text, "[[c|L]] [[b]] [[c]]");
    assert.equal(count, 2);
    assert.deepEqual(WikiStore.rewriteBody("[[a|L]] [[b]] [[a]]", { a: "c" }), [text, count]);
    assert.equal(WIKI_LINK_RE.lastIndex, 0);
  });
});

describe("WikiStore bloatCheck", () => {
  it("returns zeroed snake_case wire object on an empty store", (t) => {
    const wiki = makeWiki(makeTempDir(t));
    const result = wiki.bloatCheck();
    assert.deepEqual(result, {
      wiki_chars: 0,
      source_chars: 0,
      ratio: 0,
      borges_warning: false,
    });
    assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  });

  it("never warns when source_chars is below 1000 even if ratio is huge", (t) => {
    const store = new MemStore(makeTempDir(t));
    const wiki = new WikiStore(store);
    const transcripts = new TranscriptStore(store);
    const notes = new NoteStore(store);

    transcripts.append("sess-1", "user", "message", "t".repeat(600));
    notes.create({ body: "n".repeat(399), sessionId: "sess-1" });
    wiki.upsert({ slug: "huge-map", title: "Huge Map", body: "w".repeat(2000) });

    const result = wiki.bloatCheck();
    assert.equal(result.source_chars, 999);
    assert.equal(result.wiki_chars, 2000);
    assert.ok(Math.abs(result.ratio - 2000 / 999) < 1e-12);
    assert.equal(result.borges_warning, false);
  });

  it("enforces exact source_chars >= 1000 and ratio > threshold boundaries, counting stale notes and excluding index.md", (t) => {
    const store = new MemStore(makeTempDir(t));
    const wiki = new WikiStore(store);
    const transcripts = new TranscriptStore(store);
    const notes = new NoteStore(store);

    transcripts.append("sess-1", "assistant", "message", "t".repeat(600));
    const stale = notes.create({ body: "n".repeat(400), sessionId: "sess-1", status: "stale" });
    assert.equal(stale.status, "stale");

    wiki.upsert({ slug: "map", title: "Map", body: "w".repeat(800) });
    const atBoundary = wiki.bloatCheck();
    assert.deepEqual(atBoundary, {
      wiki_chars: 800,
      source_chars: 1000,
      ratio: 0.8,
      borges_warning: false,
    });

    wiki.upsert({ slug: "extra", title: "Extra", body: "w" });
    const over = wiki.bloatCheck();
    assert.equal(over.wiki_chars, 801);
    assert.equal(over.source_chars, 1000);
    assert.ok(Math.abs(over.ratio - 0.801) < 1e-12);
    assert.equal(over.borges_warning, true);

    assert.ok(statSync(path.join(store.wikiDir, "index.md")).size > 0);
    assert.equal(wiki.bloatCheck().wiki_chars, 801);
  });

  it("respects custom borges_ratio_warn config and counts Unicode code points like Python", (t) => {
    const store = new MemStore(makeTempDir(t));
    const wiki = new WikiStore(store);
    const notes = new NoteStore(store);

    notes.create({ body: "🚀".repeat(1000), sessionId: "sess-1" });
    wiki.upsert({ slug: "map", title: "Map", body: "界".repeat(600) });
    const initial = wiki.bloatCheck();
    assert.equal(initial.source_chars, 1000);
    assert.equal(initial.wiki_chars, 600);
    assert.equal(initial.ratio, 0.6);
    assert.equal(initial.borges_warning, false);

    store.writeConfig({ ...DEFAULT_CONFIG, borges_ratio_warn: 0.5 });
    const configured = wiki.bloatCheck();
    assert.equal(configured.ratio, 0.6);
    assert.equal(configured.borges_warning, true);
  });
});

describe("end-to-end notes, transcripts, wiki, and context flow", () => {
  it("keeps provenance, links, context, and bloat consistent across layers", (t) => {
    const store = new MemStore(makeTempDir(t));
    const transcripts = new TranscriptStore(store);
    const notes = new NoteStore(store);
    const wiki = new WikiStore(store);
    const cm = new ContextManager(store);

    const event = transcripts.append(
      "sess-1",
      "user",
      "message",
      "Correction: PokeCenter is at the west entrance of Mt. Moon.",
    );
    const note = notes.create({
      body: "PokeCenter is at the west entrance of Mt. Moon.",
      sessionId: "sess-1",
      sourceEvents: [`sess-1:${event.id}`],
      tags: ["mt-moon"],
      status: "verified",
    });
    wiki.upsert({
      slug: "mt-moon",
      title: "Mt. Moon",
      body: "# Mt. Moon\n\nPokeCenter is at the WEST entrance. See [[route-3]].",
      sourceNotes: [note.id],
      sourceEvents: [`sess-1:${event.id}`],
    });
    wiki.upsert({
      slug: "route-3",
      title: "Route 3",
      body: "Connects to Mt. Moon via [[mt-moon|Mt. Moon]].",
      sourceNotes: [note.id],
    });
    cm.write("# Memory Index\n- [[mt-moon]] — PokeCenter is at the WEST entrance.\n");

    assert.deepEqual(wiki.danglingLinks(), []);
    assert.deepEqual(cm.brokenLinks(), []);
    assert.equal(wiki.bloatCheck().borges_warning, false);

    wiki.delete("route-3");
    assert.deepEqual(wiki.danglingLinks(), [{ source: "mt-moon", target: "route-3" }]);
    assert.equal(wiki.repairLinks({ "route-3": "mt-moon" }), 1);
    assert.deepEqual(wiki.danglingLinks(), []);
    assert.deepEqual(cm.brokenLinks(), []);
  });
});

describe("Python parity", () => {
  it("matches Python WikiStore CRUD, rendered bytes, index, graph, repair_links, and bloat_check", (t) => {
    const python = resolvePython();
    const tsRoot = makeTempDir(t);
    const pyRoot = makeTempDir(t);
    const tsStore = new MemStore(tsRoot);
    const tsWiki = new WikiStore(tsStore);
    const tsCm = new ContextManager(tsStore);

    const pySetup = runPython<{
      pages: WikiPage[];
      index: string;
      graph: ReturnType<WikiStore["graph"]>;
      dangling: ReturnType<WikiStore["danglingLinks"]>;
      bloat: BloatCheck;
      summaries: string[];
    }>(
      python,
      pyRoot,
      [
        "import json, os",
        "import mem.wiki as wiki_mod",
        "from mem.store import MemStore",
        "from mem.notes import NoteStore",
        "from mem.transcripts import TranscriptStore",
        "from mem.context import ContextManager",
        "store = MemStore(os.environ['MEM_TEST_ROOT'])",
        "ticks = iter(['2026-12-03T00:00:00.000001Z', '2026-12-03T00:00:00.000002Z', '2026-12-03T00:00:00.000003Z'])",
        "wiki_mod.now_iso = lambda: next(ticks)",
        "wiki = wiki_mod.WikiStore(store)",
        "p1 = wiki.upsert('alpha', 'Alpha', '# Alpha\\n\\nFirst line with [[beta]] and [[missing|Lost]].', source_notes=['note-20261203-000001'], source_events=['sess-1:evt_000001'])",
        "p2 = wiki.upsert('beta', '数据库: \"Beta\"', '中文\\r\\n第二行 [[alpha|月见山]] 🚀')",
        "p3 = wiki.upsert('gamma', 'Gamma', '[[alpha]] and [[Bad_Slug]] and [[index]]')",
        "notes = NoteStore(store)",
        "notes.create('🚀' * 400, 'sess-1', status='stale')",
        "TranscriptStore(store).append('sess-1', 'user', 'message', '界' * 600)",
        "ContextManager(store).write('# Memory Index\\n- [[alpha]]\\n')",
        "print(json.dumps({",
        "  'pages': [p.to_dict() for p in wiki.list()],",
        "  'index': (store.wiki_dir / 'index.md').read_text(encoding='utf-8'),",
        "  'graph': wiki.graph(),",
        "  'dangling': wiki.dangling_links(),",
        "  'bloat': wiki.bloat_check(),",
        "  'summaries': [wiki_mod.summarize_body(p.body) for p in wiki.list()],",
        "}, ensure_ascii=False))",
      ].join("\n"),
    );

    for (const spec of [
      {
        slug: "alpha",
        title: "Alpha",
        body: "# Alpha\n\nFirst line with [[beta]] and [[missing|Lost]].",
        sourceNotes: ["note-20261203-000001"],
        sourceEvents: ["sess-1:evt_000001"],
      },
      {
        slug: "beta",
        title: '数据库: "Beta"',
        body: "中文\r\n第二行 [[alpha|月见山]] 🚀",
      },
      {
        slug: "gamma",
        title: "Gamma",
        body: "[[alpha]] and [[Bad_Slug]] and [[index]]",
      },
    ]) {
      tsWiki.upsert(spec);
    }
    new NoteStore(tsStore).create({ body: "🚀".repeat(400), sessionId: "sess-1", status: "stale" });
    new TranscriptStore(tsStore).append("sess-1", "user", "message", "界".repeat(600));
    tsCm.write("# Memory Index\n- [[alpha]]\n");

    const normalize = (pages: WikiPage[]) => pages.map(({ updated_at: _updated_at, ...rest }) => rest);
    assert.deepEqual(normalize(tsWiki.list()), normalize(pySetup.pages));
    assert.equal(readIndex(tsStore), pySetup.index);
    assert.deepEqual(tsWiki.graph(), pySetup.graph);
    assert.deepEqual(tsWiki.danglingLinks(), pySetup.dangling);
    assert.deepEqual(tsWiki.bloatCheck(), pySetup.bloat);
    assert.deepEqual(tsWiki.list().map((p) => summarizeBody(p.body)), pySetup.summaries);

    for (const page of tsWiki.list()) {
      const raw = readFileSync(tsWiki.pagePath(page.slug), "utf8");
      assert.ok(raw.includes(`slug: ${page.slug}\n`));
      assert.ok(raw.endsWith(`\n${page.body}\n`) || page.body === "");
    }

    const pyDelete = runPython<{
      count: number;
      graph: ReturnType<WikiStore["graph"]>;
      dangling: ReturnType<WikiStore["danglingLinks"]>;
      index: string;
      memory: string;
      bodies: Record<string, string>;
    }>(
      python,
      pyRoot,
      [
        "import json, os",
        "from mem.store import MemStore",
        "from mem.wiki import WikiStore",
        "from mem.context import ContextManager",
        "store = MemStore(os.environ['MEM_TEST_ROOT'])",
        "wiki = WikiStore(store)",
        "wiki.delete('beta')",
        "count = wiki.repair_links({'missing': 'alpha', 'Bad_Slug': 'gamma'})",
        "print(json.dumps({",
        "  'count': count,",
        "  'graph': wiki.graph(),",
        "  'dangling': wiki.dangling_links(),",
        "  'index': (store.wiki_dir / 'index.md').read_text(encoding='utf-8'),",
        "  'memory': ContextManager(store).load(),",
        "  'bodies': {p.slug: p.body for p in wiki.list()},",
        "}, ensure_ascii=False))",
      ].join("\n"),
    );

    assert.equal(tsWiki.delete("beta"), undefined);
    const tsCount = tsWiki.repairLinks({ missing: "alpha", Bad_Slug: "gamma" });
    assert.equal(tsCount, pyDelete.count);
    assert.deepEqual(tsWiki.graph(), pyDelete.graph);
    assert.deepEqual(tsWiki.danglingLinks(), pyDelete.dangling);
    assert.equal(readIndex(tsStore), pyDelete.index);
    assert.equal(tsCm.load(), pyDelete.memory);
    assert.deepEqual(
      Object.fromEntries(tsWiki.list().map((p) => [p.slug, p.body])),
      pyDelete.bodies,
    );
  });

  it("reads Python-written wiki pages byte-for-byte and rejects the same corrupt pages", (t) => {
    const python = resolvePython();
    const root = makeTempDir(t);
    new MemStore(root);

    const pyResult = runPython<{
      page: WikiPage;
      raw_base64: string;
      errors: Record<string, string>;
      now: string;
    }>(
      python,
      root,
      [
        "import base64, json, os",
        "from mem.store import MemStore, atomic_write_text",
        "from mem.wiki import WikiStore",
        "store = MemStore(os.environ['MEM_TEST_ROOT'])",
        "wiki = WikiStore(store)",
        "page = wiki.upsert('py-page', 'Py: \"Title\"', '\\n\\nLine 1\\r\\nLine 2\\n\\n', source_notes=['note-20261203-abcdef'])",
        "raw = (store.wiki_dir / 'py-page.md').read_bytes()",
        "missing_field = store.wiki_dir / 'missing-field.md'",
        "bad_utf8 = store.wiki_dir / 'bad-utf8.md'",
        "errors = {}",
        "atomic_write_text(missing_field, '---\\nslug: missing-field\\ntitle: Broken\\n---\\nBody\\n')",
        "try:",
        "    wiki.get('missing-field')",
        "except ValueError as exc:",
        "    errors['missing'] = str(exc)",
        "bad_utf8.write_bytes(b'\\xff\\xfe')",
        "try:",
        "    wiki.get('bad-utf8')",
        "except ValueError as exc:",
        "    errors['utf8'] = str(exc)",
        "print(json.dumps({'page': page.to_dict(), 'raw_base64': base64.b64encode(raw).decode(), 'errors': errors}, ensure_ascii=False))",
      ].join("\n"),
    );

    const tsWiki = new WikiStore(new MemStore(root));
    assert.deepEqual(tsWiki.get("py-page"), pyResult.page);
    assert.deepEqual(
      readFileSync(path.join(tsWiki.store.wikiDir, "py-page.md")).toString("base64"),
      pyResult.raw_base64,
    );
    assert.throws(() => tsWiki.get("missing-field"), /updated_at/);
    assert.throws(() => tsWiki.get("bad-utf8"), /UTF-8/);
    assert.match(pyResult.errors.missing, /updated_at/);
    assert.match(pyResult.errors.utf8, /UTF-8/);
    assert.equal(typeof nowIso(), "string");
  });
});
