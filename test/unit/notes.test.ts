import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import {
  FRONTMATTER_FENCE,
  FrontmatterError,
  dumpFrontmatter,
  parseFrontmatter,
  parseFrontmatterBlock,
  serializeFrontmatter,
  type FrontmatterMetadata,
} from "../../src/frontmatter.js";
import {
  NOTE_ID_RE,
  NOTE_STATUSES,
  nowIso,
  parseMemoryNote,
  validateMemoryNote,
  type MemoryNote,
  type NoteStatus,
} from "../../src/models.js";
import {
  NOTE_SUFFIX,
  NoteError,
  NoteExistsError,
  NoteNotFoundError,
  NoteStore,
} from "../../src/notes.js";
import { MemStore } from "../../src/store.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const IS_POSIX = process.platform !== "win32";

function makeTempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "mem-notes-test-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeNotes(root: string): { store: MemStore; notes: NoteStore } {
  const store = new MemStore(root);
  return { store, notes: new NoteStore(store) };
}

function validMetadata(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "note-20261203-abcdef",
    created_at: "2026-12-03T08:00:00.000000Z",
    updated_at: "2026-12-03T08:00:00.000000Z",
    session_id: "sess-alpha",
    status: "unverified",
    tags: ["mt-moon"],
    source_events: ["sess-alpha:evt_000001"],
    use_count: 0,
    ...overrides,
  };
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
      ["-c", "import sys; assert sys.version_info >= (3, 11); import mem.notes"],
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
  throw new Error("No Python >= 3.11 interpreter could import mem.notes");
}

function runPython(
  python: string,
  script: string,
  options: { input?: string; root?: string } = {},
): string {
  const proc = spawnSync(python, ["-c", script], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PYTHONPATH: path.join(REPO_ROOT, "python", "src"),
      ...(options.root === undefined ? {} : { MEM_TEST_ROOT: options.root }),
    },
    input: options.input,
    encoding: "utf8",
  });
  assert.equal(proc.status, 0, proc.stderr);
  return proc.stdout;
}

const SCALAR_AND_LIST_CASES: Array<[string, unknown]> = [
  ["unverified", "unverified"],
  ["empty string", ""],
  ["padded", "   padded   "],
  ["quotes and backslash", 'quote "inside" and \\ backslash'],
  ["newline and tab", "line1\nline2\ttabbed"],
  ["bool word true", "true"],
  ["bool word FALSE", "FALSE"],
  ["null word", "null"],
  ["int word", "123"],
  ["negative int word", "-42"],
  ["float word", "1.5"],
  ["heading", "#heading"],
  ["list item", "- list item"],
  ["key value", "key: value"],
  ["trailing colon", "trailing:"],
  ["comma and bracket", "a, b [c]"],
  ["bracketed", "[bracketed]"],
  ["braced", "{braced}"],
  ["single quoted", "'single quoted'"],
  ["yaml indicators", "@mention & !important | >"],
  ["chinese and emoji", "你好，世界 🚀"],
  ["mixed chinese", "PokeCenter 在 Mt. Moon 西边"],
  ["iso timestamp", "2026-12-03T08:00:00.123456Z"],
  ["event ref", "sess-alpha:evt_000001"],
  ["unicode line separators", "line\u2028separator\u2029paragraph"],
  ["leading newline", "\nleading"],
  ["trailing crlf", "trailing\r\n"],
  ["python-only whitespace", "\u0085nel\u0085"],
  ["zero", 0],
  ["positive int", 42],
  ["negative int", -7],
  ["true bool", true],
  ["false bool", false],
  ["empty list", []],
  ["string list", ["a", "b"]],
  ["tricky string list", ["a,b", 'quote " here', "c:d", "你好", ""]],
  ["int list", [1, -2, 0]],
  ["bool list", [true, false]],
  ["mixed list", ["mixed", 1, true, "2"]],
];

describe("frontmatter", () => {
  it("exports the v1 fence and note suffix constants", () => {
    assert.equal(FRONTMATTER_FENCE, "---");
    assert.equal(NOTE_SUFFIX, ".md");
  });

  it("round-trips scalars and inline lists with exact types", () => {
    for (const [label, value] of SCALAR_AND_LIST_CASES) {
      const text = serializeFrontmatter({ field: value }, "Body line 1\n\nBody line 2");
      const [metadata, body] = parseFrontmatter(text);
      assert.ok(Object.hasOwn(metadata, "field"), label);
      assert.deepEqual(metadata.field, value, label);
      assert.equal(typeof metadata.field, typeof value, label);
      assert.equal(Array.isArray(metadata.field), Array.isArray(value), label);
      assert.equal(body, "Body line 1\n\nBody line 2", label);
    }
  });

  it("round-trips full notes preserving Unicode and inline --- in body", () => {
    const metadata = validMetadata({
      status: "verified",
      tags: ["mt-moon", "路线, 东边", 'say "hi"'],
      source_events: ["sess-alpha:evt_000001", "sess-beta:evt_000042"],
      use_count: 3,
    });
    const body = "# Mt. Moon 路线\n\nPokeCenter 在西边 🚀\n\n---\n\n上文分隔线不影响 frontmatter。";
    const text = serializeFrontmatter(metadata, body);

    assert.ok(text.startsWith("---\n"));
    assert.ok(text.includes("\n---\n\n# Mt. Moon 路线"));
    assert.ok(text.includes("路线, 东边"));
    assert.ok(!text.includes("\\u"));

    const [parsed, parsedBody] = parseFrontmatter(text);
    assert.deepEqual(parsed, metadata);
    assert.equal(parsedBody, body);
    assert.deepEqual(parseFrontmatter(serializeFrontmatter(parsed, parsedBody)), [
      parsed,
      parsedBody,
    ]);
  });

  it("parses hand-written bare, single-quoted, and JSON double-quoted scalars", () => {
    const raw = [
      "---",
      "id: note-20261203-abcdef",
      "session_id: sess-1",
      "status: verified",
      "count: 12",
      "ratio_string: 1.5x",
      "sci_bare: 1e5",
      "active: true",
      "archived: false",
      "empty_list: []",
      "spaced_list: [ ]",
      "bare_list: [alpha, beta-2, sess-1:evt_000001]",
      'quoted_list: ["a, b", "c\\"d", "中文"]',
      "apostrophe_list: [don't, \"a,b\"]",
      "single_quoted: 'it''s fine'",
      'space_before_comma: ["a" , "b"]',
      'trailing_spaces: "abc"   ',
      "---",
      "",
      "Body starts after blank line.",
      "",
    ].join("\n");
    const [metadata, body] = parseFrontmatter(raw);
    assert.deepEqual(metadata, {
      id: "note-20261203-abcdef",
      session_id: "sess-1",
      status: "verified",
      count: 12,
      ratio_string: "1.5x",
      sci_bare: "1e5",
      active: true,
      archived: false,
      empty_list: [],
      spaced_list: [],
      bare_list: ["alpha", "beta-2", "sess-1:evt_000001"],
      quoted_list: ["a, b", 'c"d', "中文"],
      apostrophe_list: ["don't", "a,b"],
      single_quoted: "it's fine",
      space_before_comma: ["a", "b"],
      trailing_spaces: "abc",
    });
    assert.equal(body, "Body starts after blank line.");
  });

  it("supports CRLF frontmatter and empty metadata", () => {
    const crlf = "---\r\nstatus: verified\r\ntags: [a, b]\r\n---\r\nBody 中文\r\nline2\r\n";
    const [metadata, body] = parseFrontmatter(crlf);
    assert.deepEqual(metadata, { status: "verified", tags: ["a", "b"] });
    assert.equal(body, "Body 中文\r\nline2\r");

    const emptyText = serializeFrontmatter({}, "hello");
    assert.equal(emptyText, `---\n---\n\nhello\n`);
    assert.deepEqual(parseFrontmatter(emptyText), [{}, "hello"]);
    assert.equal(serializeFrontmatter({}, "\n\n"), `---\n---\n`);
    assert.deepEqual(parseFrontmatter(`---\n---\n`), [{}, ""]);
  });

  it("preserves CR and CRLF inside bodies while stripping only outer newlines", () => {
    const body = "\r\nline1\r\nline2\rline3\n\n";
    const text = serializeFrontmatter({ a: 1 }, body);
    assert.equal(text, "---\na: 1\n---\n\n\r\nline1\r\nline2\rline3\n");
    const [metadata, parsedBody] = parseFrontmatter(text);
    assert.deepEqual(metadata, { a: 1 });
    assert.equal(parsedBody, "\r\nline1\r\nline2\rline3");
  });

  it("handles __proto__ keys and values without prototype pollution", () => {
    const input = JSON.parse('{"__proto__":"val","constructor":"ok","toString":1}') as Record<
      string,
      unknown
    >;
    const dumped = dumpFrontmatter(input);
    assert.equal(dumped, "__proto__: val\nconstructor: ok\ntoString: 1\n");
    const [parsed] = parseFrontmatter(`---\n${dumped}---\nbody`);
    assert.deepEqual(Object.keys(parsed), ["__proto__", "constructor", "toString"]);
    assert.equal(Object.hasOwn(parsed, "__proto__"), true);
    assert.equal(parsed.__proto__, "val");
    assert.equal(Object.getPrototypeOf(parsed), Object.prototype);
  });

  const MALFORMED_FRONTMATTER: string[] = [
    "",
    "no frontmatter at all",
    "\n---\nkey: val\n---\nbody",
    " ---\nkey: val\n---\nbody",
    "--- \nkey: val\n---\nbody",
    "\ufeff---\nkey: val\n---\nbody",
    "---\nkey: val\nbody without closing fence",
    "---\nkey: val\n---   \nbody",
    "---\njust a line without colon\n---\nbody",
    "---\nkey:\n---\nbody",
    "---\nkey:   \n---\nbody",
    "---\n123: val\n---\nbody",
    "---\nbad key: val\n---\nbody",
    "---\n: val\n---\nbody",
    "---\nkey : val\n---\nbody",
    "---\nkey: a\nkey: b\n---\nbody",
    "---\nparent:\n  child: val\n---\nbody",
    "---\n\tkey: val\n---\nbody",
    "---\n\u00a0key: val\n---\nbody",
    '---\nkey: "unclosed\n---\nbody',
    "---\nkey: 'unclosed\n---\nbody",
    '---\nkey: "bad \\q escape"\n---\nbody',
    '---\nkey: "bad \\x41 escape"\n---\nbody',
    '---\nkey: "raw \t tab"\n---\nbody',
    '---\nkey: "abc" trailing\n---\nbody',
    '---\nkey: "abc" "def"\n---\nbody',
    "---\nkey: 'abc' trailing\n---\nbody",
    "---\nkey: [a, b\n---\nbody",
    "---\nkey: [a, b]]\n---\nbody",
    "---\nkey: [[a], b]\n---\nbody",
    "---\nkey: ]\n---\nbody",
    "---\nkey: [a, b,]\n---\nbody",
    "---\nkey: [a, , b]\n---\nbody",
    "---\nkey: [,]\n---\nbody",
    "---\nkey: [a: b]\n---\nbody",
    "---\nkey: [a, \"unclosed]\n---\nbody",
    "---\nkey: [a, 'unclosed]\n---\nbody",
    "---\nkey: foo: bar\n---\nbody",
    "---\nkey: 1.5\n---\nbody",
    "---\nkey: -0.25\n---\nbody",
    "---\nkey: +.5\n---\nbody",
    "---\nkey: 1.5e5\n---\nbody",
    "---\nkey: null\n---\nbody",
    "---\nkey: Null\n---\nbody",
    "---\nkey: NULL\n---\nbody",
    "---\nkey: ~\n---\nbody",
    "---\nkey: |\n  block\n---\nbody",
    "---\nkey: >\n  folded\n---\nbody",
    "---\nkey: {nested: 1}\n---\nbody",
    "---\nkey: &anchor val\n---\nbody",
    "---\nkey: *alias\n---\nbody",
    "---\nkey: ?complex\n---\nbody",
    "---\nkey: `backtick\n---\nbody",
    "---\nkey: [null]\n---\nbody",
    "---\nkey: [1.5]\n---\nbody",
  ];

  for (const badText of MALFORMED_FRONTMATTER) {
    it(`rejects malformed frontmatter: ${JSON.stringify(badText)}`, () => {
      assert.throws(() => parseFrontmatter(badText), FrontmatterError);
    });
  }

  it("rejects unsupported values and keys in dumpFrontmatter", () => {
    const badMetadata: unknown[] = [
      { key: null },
      { key: undefined },
      { key: 1.5 },
      { key: Number.NaN },
      { key: Number.POSITIVE_INFINITY },
      { key: { nested: 1 } },
      { key: [["nested"]] },
      { key: new Set(["a"]) },
      { key: () => 1 },
      { key: Symbol("x") },
      { key: "\ud800" },
      { "bad key": "val" },
      { "": "val" },
      { "key\n": "val" },
      { "key\r": "val" },
      { "key\u00a0": "val" },
      "not a mapping",
      ["not", "a", "mapping"],
      null,
      undefined,
      42,
    ];
    for (const metadata of badMetadata) {
      assert.throws(
        () => dumpFrontmatter(metadata as Record<string, unknown>),
        FrontmatterError,
      );
    }
  });

  it("rejects unsafe integers on dump and parse while round-tripping safe integer bounds", () => {
    const unsafeValues = [
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      Number.MIN_SAFE_INTEGER - 1,
      1e21,
    ];
    for (const value of unsafeValues) {
      assert.throws(() => dumpFrontmatter({ key: value }), FrontmatterError);
      assert.throws(() => dumpFrontmatter({ key: [value] }), FrontmatterError);
    }

    for (const token of [
      "9007199254740992",
      "9007199254740993",
      "-9007199254740993",
      "1000000000000000000000",
      "+99999999999999999999999999",
    ]) {
      assert.throws(() => parseFrontmatter(`---\nkey: ${token}\n---\nbody`), FrontmatterError);
      assert.throws(() => parseFrontmatter(`---\nkey: [1, ${token}]\n---\nbody`), FrontmatterError);
    }

    const safe = {
      max: Number.MAX_SAFE_INTEGER,
      min: Number.MIN_SAFE_INTEGER,
      zero: 0,
      negZero: -0,
      list: [Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER],
    };
    const [parsed] = parseFrontmatter(serializeFrontmatter(safe, "body"));
    assert.deepEqual(parsed, {
      max: 9007199254740991,
      min: -9007199254740991,
      zero: 0,
      negZero: 0,
      list: [9007199254740991, -9007199254740991],
    });
    assert.ok(Object.is(parsed.negZero, 0));
  });

  it("rejects non-string inputs to frontmatter helpers", () => {
    assert.throws(() => parseFrontmatter(null as unknown as string), /str/);
    assert.throws(() => parseFrontmatter(123 as unknown as string), /str/);
    assert.throws(() => parseFrontmatterBlock(123 as unknown as string), /str/);
    assert.throws(() => serializeFrontmatter({ a: 1 }, null as unknown as string), /str/);
  });

  it("rejects unsupported scalars in parseFrontmatterBlock with line numbers", () => {
    assert.throws(() => parseFrontmatterBlock("a: 1\nb:\n  c: 2"), /on line 2/);
    assert.throws(() => parseFrontmatterBlock("a: 1\nb: 2\n  c: 3"), /Line 3/);
    assert.throws(() => parseFrontmatterBlock("a: 1\na: 2"), /duplicate frontmatter key/);
    assert.deepEqual(parseFrontmatterBlock("\n\r\n  \n"), {});
  });
});

describe("NoteStore", () => {
  it("persists Markdown with required frontmatter and returns a valid MemoryNote", (t) => {
    const { store, notes } = makeNotes(makeTempDir(t));
    const note = notes.create({
      body: "  PokeCenter is on the west side of Mt. Moon.\nSecond line.  ",
      sessionId: "sess-alpha",
      sourceEvents: ["sess-alpha:evt_000001", "sess-alpha:evt_000003"],
      tags: ["mt-moon", "route"],
      status: "unverified",
    });

    assert.match(note.id, NOTE_ID_RE);
    assert.equal(note.session_id, "sess-alpha");
    assert.equal(note.body, "PokeCenter is on the west side of Mt. Moon.\nSecond line.");
    assert.equal(note.status, "unverified");
    assert.equal(note.use_count, 0);
    assert.ok(note.created_at.endsWith("Z"));
    assert.equal(note.created_at, note.updated_at);

    const filePath = path.join(store.notesDir, `${note.id}.md`);
    const raw = readFileSync(filePath, "utf8");
    const [metadata, body] = parseFrontmatter(raw);
    assert.deepEqual(Object.keys(metadata), [
      "id",
      "created_at",
      "updated_at",
      "session_id",
      "status",
      "tags",
      "source_events",
      "use_count",
    ]);
    assert.equal(metadata.id, note.id);
    assert.deepEqual(metadata.tags, ["mt-moon", "route"]);
    assert.deepEqual(metadata.source_events, ["sess-alpha:evt_000001", "sess-alpha:evt_000003"]);
    assert.equal(body, note.body);
    assert.deepEqual(notes.get(note.id), note);
    assert.deepEqual(parseMemoryNote(notes.get(note.id)), note);
  });

  for (const body of [
    "a\r\nb",
    "line1\r\nline2\rline3\nline4",
    "中文\r\n第二行\r第三行",
    "start\r\nleading-crlf\rand-cr",
  ]) {
    it(`preserves CRLF and CR line endings byte-for-byte: ${JSON.stringify(body)}`, (t) => {
      const { store, notes } = makeNotes(makeTempDir(t));
      const note = notes.create({ body, sessionId: "sess-crlf" });
      assert.equal(note.body, body);
      assert.deepEqual(notes.get(note.id), note);
      assert.deepEqual(notes.list(), [note]);

      const rawBytes = readFileSync(path.join(store.notesDir, `${note.id}.md`));
      assert.ok(rawBytes.includes(Buffer.from(body, "utf8")));

      const newBody = `${body}\r\nupdated\rline`;
      const updated = notes.update(note.id, { body: newBody });
      assert.equal(updated.body, newBody);
      assert.deepEqual(notes.get(note.id), updated);
      assert.ok(
        readFileSync(path.join(store.notesDir, `${note.id}.md`)).includes(
          Buffer.from(newBody, "utf8"),
        ),
      );
    });
  }

  it("trims outer whitespace on create while preserving interior CR and CRLF", (t) => {
    const { notes } = makeNotes(makeTempDir(t));
    const note = notes.create({
      body: "\r\n  trimmed\r\nbody\rline \r\n",
      sessionId: "sess-crlf",
    });
    assert.equal(note.body, "trimmed\r\nbody\rline");
    assert.deepEqual(notes.get(note.id), note);
  });

  it("matches Python str.strip() semantics for \\u0085, \\u001c, and \\ufeff bodies, tags, and IDs", (t) => {
    const { store, notes } = makeNotes(makeTempDir(t));

    for (const blank of ["\u0085", "\u001c", "\u001d", "\u001e", "\u001f", " \u0085\u001c\n"]) {
      assert.throws(() => notes.create({ body: blank, sessionId: "sess-1" }), /body/);
      assert.throws(() => notes.create({ body: "ok", sessionId: blank }), /session_id/);
      assert.throws(() => notes.create({ body: "ok", sessionId: "sess-1", noteId: blank }), /note_id/);
      assert.throws(
        () => notes.create({ body: "ok", sessionId: "sess-1", tags: ["keep", blank] }),
        /tags/,
      );
      assert.throws(
        () => notes.create({ body: "ok", sessionId: "sess-1", sourceEvents: [blank] }),
        /source_events/,
      );
    }
    assert.throws(() => notes.get("\u0085"), /note_id/);
    assert.throws(() => notes.update("\u001c", { status: "verified" }), /note_id/);
    assert.throws(() => notes.delete("\u0085"), /note_id/);
    assert.deepEqual(readdirSync(store.notesDir), []);

    const bomBody = "\ufeff";
    const bomTag = "\ufeff";
    const bomNote = notes.create({
      body: `\u0085\u001c  ${bomBody} body \u001f\u0085`,
      sessionId: "sess-bom",
      tags: [bomTag, "\ufeff padded \ufeff"],
      noteId: "\ufeff",
    });
    assert.equal(bomNote.id, "\ufeff");
    assert.equal(bomNote.body, "\ufeff body");
    assert.deepEqual(bomNote.tags, ["\ufeff", "\ufeff padded \ufeff"]);
    assert.deepEqual(notes.get("\ufeff"), bomNote);
    assert.deepEqual(notes.list(), [bomNote]);

    const updated = notes.update("\ufeff", { body: `\u001c${bomBody}\u0085` });
    assert.equal(updated.body, bomBody);
    assert.deepEqual(notes.get("\ufeff"), updated);
  });

  it("supports defaults, custom IDs, iterables, uniqueness, and duplicate rejection", (t) => {
    const { notes } = makeNotes(makeTempDir(t));
    const note = notes.create({ body: "Simple observation", sessionId: "sess-1" });
    assert.equal(note.status, "unverified");
    assert.deepEqual(note.tags, []);
    assert.deepEqual(note.source_events, []);
    assert.equal(note.use_count, 0);

    function* tagGen(): Generator<string> {
      yield "a";
      yield "b";
    }
    const custom = notes.create({
      body: "Custom id",
      sessionId: "sess-1",
      tags: tagGen(),
      sourceEvents: new Set(["sess-1:evt_000001"]),
      noteId: "custom-note",
    });
    assert.equal(custom.id, "custom-note");
    assert.deepEqual(custom.tags, ["a", "b"]);
    assert.deepEqual(custom.source_events, ["sess-1:evt_000001"]);
    assert.deepEqual(notes.get("custom-note"), custom);

    assert.throws(
      () => notes.create({ body: "Duplicate", sessionId: "sess-1", noteId: "custom-note" }),
      (err: unknown) => {
        assert.ok(err instanceof NoteExistsError);
        assert.equal((err as NodeJS.ErrnoException).code, "EEXIST");
        assert.match(err.message, /custom-note/);
        return true;
      },
    );
    assert.deepEqual(notes.get("custom-note"), custom);

    const generated = new Set(
      Array.from({ length: 25 }, (_, index) => notes.create({ body: `note ${index}`, sessionId: "sess-1" }).id),
    );
    assert.equal(generated.size, 25);
    for (const id of generated) {
      assert.match(id, NOTE_ID_RE);
    }
  });

  it("rejects empty, blank, or non-string bodies without writing files", (t) => {
    const { store, notes } = makeNotes(makeTempDir(t));
    const badBodies: unknown[] = ["", "   ", "\n\t  \r\n", null, 123, ["text"], "\ud800"];
    for (const body of badBodies) {
      assert.throws(() => notes.create({ body: body as string, sessionId: "sess-1" }), /body/);
    }
    assert.deepEqual(readdirSync(store.notesDir), []);
  });

  it("rejects invalid statuses without writing files", (t) => {
    const { store, notes } = makeNotes(makeTempDir(t));
    const badStatuses: unknown[] = ["", "active", "VERIFIED", null, 1, [], {}];
    for (const status of badStatuses) {
      assert.throws(
        () => notes.create({ body: "body", sessionId: "sess-1", status: status as NoteStatus }),
        /status/,
      );
    }
    assert.deepEqual(readdirSync(store.notesDir), []);
  });

  it("rejects path traversal and unsafe note IDs across all methods", (t) => {
    const root = makeTempDir(t);
    const { store, notes } = makeNotes(root);
    const outside = path.join(root, "escape.md");
    const badIds: unknown[] = ["", "   ", ".", "..", "../escape", "a/b", "a\\b", "/abs", "a\0b", null, 42, "\ud800"];

    for (const badId of badIds) {
      const id = badId as string;
      if (badId !== null) {
        assert.throws(() => notes.create({ body: "body", sessionId: "sess-1", noteId: id }), NoteError);
      }
      assert.throws(() => notes.get(id), NoteError);
      assert.throws(() => notes.update(id, { status: "verified" }), NoteError);
      assert.throws(() => notes.delete(id), NoteError);
      assert.throws(() => notes.notePath(id), NoteError);
    }
    assert.equal(existsSync(outside), false);
    assert.deepEqual(readdirSync(store.notesDir), []);
  });

  it("rejects unsafe session IDs", (t) => {
    const { notes } = makeNotes(makeTempDir(t));
    const badSessions: unknown[] = ["", "  ", "..", "../s", "a/b", "a\\b", "a\0b", null, 42, "\ud800"];
    for (const sessionId of badSessions) {
      assert.throws(
        () => notes.create({ body: "body", sessionId: sessionId as string }),
        /session_id/,
      );
    }
  });

  it("rejects malformed tags and sourceEvents", (t) => {
    const { notes } = makeNotes(makeTempDir(t));
    const cases: Array<[string, unknown]> = [
      ["tags", "not-a-list"],
      ["tags", ["ok", ""]],
      ["tags", ["   "]],
      ["tags", [123]],
      ["tags", 42],
      ["tags", { a: 1 }],
      ["tags", Buffer.from("ab")],
      ["sourceEvents", "sess-1:evt_000001"],
      ["sourceEvents", [""]],
      ["sourceEvents", [null]],
      ["sourceEvents", { a: 1 }],
      ["sourceEvents", 42],
    ];
    for (const [field, value] of cases) {
      assert.throws(
        () =>
          notes.create({
            body: "body",
            sessionId: "sess-1",
            [field]: value,
          } as unknown as Parameters<NoteStore["create"]>[0]),
        new RegExp(field === "sourceEvents" ? "source_events" : field),
      );
    }
  });

  it("raises NoteNotFoundError for missing notes", (t) => {
    const { notes } = makeNotes(makeTempDir(t));
    assert.throws(() => notes.get("note-20261203-000000"), NoteNotFoundError);
    assert.throws(() => notes.delete("note-20261203-000000"), NoteNotFoundError);
    assert.throws(() => notes.update("note-20261203-000000", { status: "verified" }), NoteNotFoundError);
  });

  it("lists notes sorted by ID, filters by status, and skips non-note entries", (t) => {
    const { store, notes } = makeNotes(makeTempDir(t));
    const first = notes.create({ body: "first", sessionId: "s", noteId: "note-20261203-000001", status: "verified" });
    const second = notes.create({ body: "second", sessionId: "s", noteId: "note-20261203-000002", status: "unverified" });
    const third = notes.create({ body: "third", sessionId: "s", noteId: "note-20261203-000003", status: "stale" });
    const fourth = notes.create({ body: "fourth", sessionId: "s", noteId: "note-20261203-000004", status: "verified" });

    writeFileSync(path.join(store.notesDir, "README.txt"), "ignore me", "utf8");
    mkdirSync(path.join(store.notesDir, "nested.md"));

    assert.deepEqual(notes.list(), [first, second, third, fourth]);
    assert.deepEqual(notes.list("verified"), [first, fourth]);
    assert.deepEqual(notes.list("unverified"), [second]);
    assert.deepEqual(notes.list("stale"), [third]);
    assert.throws(() => notes.list("bogus" as NoteStatus), /status/);
  });

  it("defaults optional frontmatter fields on minimal hand-written notes", (t) => {
    const { store, notes } = makeNotes(makeTempDir(t));
    const filePath = path.join(store.notesDir, "note-20261203-abcdef.md");
    writeFileSync(
      filePath,
      [
        "---",
        "id: note-20261203-abcdef",
        "created_at: 2026-12-03T08:00:00Z",
        "updated_at: 2026-12-03T08:00:00Z",
        "session_id: sess-1",
        "---",
        "Minimal hand-written note.",
        "",
      ].join("\n"),
      "utf8",
    );

    const loaded = notes.get("note-20261203-abcdef");
    assert.equal(loaded.status, "unverified");
    assert.deepEqual(loaded.tags, []);
    assert.deepEqual(loaded.source_events, []);
    assert.equal(loaded.use_count, 0);
    assert.equal(loaded.body, "Minimal hand-written note.");
  });

  it("rejects corrupt note files on get and list", (t) => {
    const { store, notes } = makeNotes(makeTempDir(t));
    const rawContents = [
      "no frontmatter\n",
      "---\nid: note-20261203-abcdef\n---\nbody\n",
      serializeFrontmatter(validMetadata({ status: "invalid" }), "body"),
      serializeFrontmatter(validMetadata({ extra_field: "typo" }), "body"),
      serializeFrontmatter(validMetadata({ id: "note-20261203-ffffff" }), "body"),
      serializeFrontmatter(validMetadata({ use_count: -1 }), "body"),
      serializeFrontmatter(validMetadata({ use_count: true }), "body"),
      serializeFrontmatter(validMetadata({ use_count: "3" }), "body"),
      serializeFrontmatter(validMetadata({ tags: "notalist" }), "body"),
      serializeFrontmatter(validMetadata({ source_events: [""] }), "body"),
      serializeFrontmatter(validMetadata(), "   "),
      serializeFrontmatter(validMetadata({ session_id: "../escape" }), "body"),
    ];
    const filePath = path.join(store.notesDir, "note-20261203-abcdef.md");
    for (const raw of rawContents) {
      writeFileSync(filePath, raw, "utf8");
      assert.throws(() => notes.get("note-20261203-abcdef"), NoteError);
      assert.throws(() => notes.list(), NoteError);
    }
  });

  it("rejects invalid UTF-8 and BOM-prefixed note files", (t) => {
    const { store, notes } = makeNotes(makeTempDir(t));
    const filePath = path.join(store.notesDir, "note-20261203-abcdef.md");
    writeFileSync(filePath, Buffer.from([0x2d, 0x2d, 0x2d, 0x0a, 0x6b, 0x3a, 0x20, 0xff, 0xfe, 0x0a]));
    assert.throws(() => notes.get("note-20261203-abcdef"), /UTF-8/);

    writeFileSync(filePath, `\ufeff${serializeFrontmatter(validMetadata(), "body")}`, "utf8");
    assert.throws(() => notes.get("note-20261203-abcdef"), /frontmatter fence/);
  });

  it("transitions through unverified -> verified -> stale -> unverified and refreshes updated_at", (t) => {
    const { notes } = makeNotes(makeTempDir(t));
    const note = notes.create({ body: "Hypothesis: PokeCenter is east", sessionId: "sess-1", status: "unverified" });
    const originalCreated = note.created_at;
    const originalUpdated = note.updated_at;

    const verified = notes.update(note.id, {
      body: "Verified: PokeCenter is west",
      status: "verified",
      tags: ["mt-moon", "corrected"],
      sourceEvents: ["sess-1:evt_000001", "sess-1:evt_000009"],
      incrementUse: true,
    });
    assert.equal(verified.status, "verified");
    assert.equal(verified.body, "Verified: PokeCenter is west");
    assert.deepEqual(verified.tags, ["mt-moon", "corrected"]);
    assert.deepEqual(verified.source_events, ["sess-1:evt_000001", "sess-1:evt_000009"]);
    assert.equal(verified.use_count, 1);
    assert.equal(verified.created_at, originalCreated);
    assert.notEqual(verified.updated_at, originalUpdated);

    const stale = notes.update(note.id, { status: "stale" });
    assert.equal(stale.status, "stale");
    assert.equal(stale.body, verified.body);
    assert.deepEqual(stale.tags, verified.tags);
    assert.deepEqual(stale.source_events, verified.source_events);
    assert.equal(stale.use_count, 1);
    assert.equal(stale.created_at, originalCreated);
    assert.notEqual(stale.updated_at, verified.updated_at);

    const reopened = notes.update(note.id, { status: "unverified", tags: [], sourceEvents: [] });
    assert.equal(reopened.status, "unverified");
    assert.deepEqual(reopened.tags, []);
    assert.deepEqual(reopened.source_events, []);
    assert.deepEqual(notes.get(note.id), reopened);
    assert.deepEqual(new Set(NOTE_STATUSES), new Set(["unverified", "verified", "stale"]));
  });

  it("accumulates use_count, refreshes timestamps monotonically, and validates incrementUse", (t) => {
    const { notes } = makeNotes(makeTempDir(t));
    const note = notes.create({ body: "Frequently used rule", sessionId: "sess-1" });

    const seenTimestamps = new Set([note.updated_at]);
    let previousUpdated = note.updated_at;
    let current = note;
    for (let expectedCount = 1; expectedCount <= 5; expectedCount += 1) {
      current = notes.update(note.id, { incrementUse: true });
      assert.equal(current.use_count, expectedCount);
      assert.equal(current.status, "unverified");
      assert.equal(current.body, note.body);
      assert.ok(current.updated_at > previousUpdated);
      previousUpdated = current.updated_at;
      seenTimestamps.add(current.updated_at);
    }
    assert.equal(seenTimestamps.size, 6);
    assert.equal(notes.get(note.id).use_count, 5);

    const unchanged = notes.update(note.id, { incrementUse: false });
    assert.equal(unchanged.use_count, 5);
    assert.ok(!seenTimestamps.has(unchanged.updated_at));
    assert.ok(unchanged.updated_at > current.updated_at);
  });

  it("leaves stored file bytes untouched on failed update", (t) => {
    const { store, notes } = makeNotes(makeTempDir(t));
    const note = notes.create({
      body: "Original body",
      sessionId: "sess-1",
      tags: ["keep"],
      sourceEvents: ["sess-1:evt_000001"],
    });
    const filePath = path.join(store.notesDir, `${note.id}.md`);
    const before = readFileSync(filePath);

    assert.throws(() => notes.update(note.id, { body: "   " }), /body/);
    assert.throws(() => notes.update(note.id, { status: "invalid" as NoteStatus }), /status/);
    assert.throws(() => notes.update(note.id, { tags: [""] }), /tags/);
    assert.throws(
      () => notes.update(note.id, { sourceEvents: "bad" as unknown as string[] }),
      /source_events/,
    );
    assert.throws(
      () => notes.update(note.id, { incrementUse: "yes" as unknown as boolean }),
      /increment_use/,
    );
    assert.throws(() => notes.update(note.id, null as unknown as Parameters<NoteStore["update"]>[1]), /patch/);
    assert.throws(() => notes.update("note-20261203-000000", { status: "verified" }), NoteNotFoundError);

    assert.deepEqual(readFileSync(filePath), before);
    assert.deepEqual(notes.get(note.id), note);
  });

  it("deletes notes and raises on missing delete", (t) => {
    const { store, notes } = makeNotes(makeTempDir(t));
    const keep = notes.create({ body: "keep", sessionId: "s" });
    const remove = notes.create({ body: "remove", sessionId: "s" });
    const removePath = path.join(store.notesDir, `${remove.id}.md`);

    notes.delete(remove.id);

    assert.equal(existsSync(removePath), false);
    assert.deepEqual(notes.list(), [keep]);
    assert.throws(() => notes.get(remove.id), NoteNotFoundError);
    assert.throws(() => notes.delete(remove.id), NoteNotFoundError);
  });

  it("rejects symlinked notes on get, update, delete, and create, and skips them in list", { skip: !IS_POSIX }, (t) => {
    const root = makeTempDir(t);
    const { store, notes } = makeNotes(root);
    const target = path.join(root, "outside.md");
    writeFileSync(target, serializeFrontmatter(validMetadata(), "outside"), "utf8");
    const link = path.join(store.notesDir, "note-20261203-abcdef.md");
    symlinkSync(target, link);

    assert.throws(() => notes.get("note-20261203-abcdef"), /symlink/);
    assert.throws(() => notes.update("note-20261203-abcdef", { status: "verified" }), /symlink/);
    assert.throws(() => notes.delete("note-20261203-abcdef"), /symlink/);
    assert.throws(
      () => notes.create({ body: "body", sessionId: "sess-1", noteId: "note-20261203-abcdef" }),
      NoteExistsError,
    );
    assert.deepEqual(notes.list(), []);
    assert.ok(existsSync(target));

    const dangling = path.join(store.notesDir, "note-20261203-000001.md");
    symlinkSync(path.join(root, "missing-target.md"), dangling);
    assert.throws(
      () => notes.create({ body: "body", sessionId: "sess-1", noteId: "note-20261203-000001" }),
      NoteExistsError,
    );
    assert.deepEqual(notes.list(), []);
  });

  it("round-trips notes through MemoryNote dict validation and timestamps", (t) => {
    const { notes } = makeNotes(makeTempDir(t));
    const created = notes.create({
      body: "玩家偏好：用中文回答",
      sessionId: "sess-zh",
      tags: ["用户偏好", "语言"],
      sourceEvents: ["sess-zh:evt_000001"],
    });
    const verified = notes.update(created.id, { status: "verified", incrementUse: true });

    const restored = parseMemoryNote(notes.get(created.id));
    assert.deepEqual(restored, verified);
    assert.ok(restored.created_at <= restored.updated_at);
    assert.ok(restored.updated_at <= nowIso());
  });
});

describe("Python parity", () => {
  it("renders byte-identical Markdown to Python NoteStore._render for rich fixtures", () => {
    const python = resolvePython();
    const fixtures: Array<{ metadata: Record<string, unknown>; body: string }> = [
      {
        metadata: validMetadata({
          status: "verified",
          tags: ["mt-moon", "路线, 东边", 'say "hi"', "it's", "line\nbreak", "tab\there", ""],
          source_events: ["sess-alpha:evt_000001", "sess-beta:evt_000042"],
          use_count: 3,
        }),
        body: "# Mt. Moon 路线\n\nPokeCenter 在西边 🚀\n\n---\n\n上文分隔线不影响 frontmatter。",
      },
      {
        metadata: validMetadata({
          id: "custom-note",
          session_id: "sess-中文",
          status: "stale",
          tags: [],
          source_events: [],
          use_count: 0,
        }),
        body: "line1\r\nline2\rline3",
      },
      {
        metadata: {
          title: "Borges & 记忆",
          count: -42,
          zero: 0,
          enabled: true,
          disabled: false,
          items: ["a,b", "[x]", "#hash", "1.5", "true", "null", "~", "- item", "a: b", "end:", " #comment", "", 0, -7, true, false],
          empty: [],
          lone_dash: "-foo",
          sci: "1e5",
        },
        body: "\n\nBody with trailing and leading newlines\n\n",
      },
    ];

    const script = [
      "import json, sys",
      "from mem.notes import serialize_frontmatter",
      "payload = json.load(sys.stdin)",
      "out = [serialize_frontmatter(item['metadata'], item['body']) for item in payload]",
      "json.dump(out, sys.stdout, ensure_ascii=False)",
    ].join("\n");
    const pyRendered = JSON.parse(
      runPython(python, script, { input: JSON.stringify(fixtures) }),
    ) as string[];

    assert.equal(pyRendered.length, fixtures.length);
    fixtures.forEach((fixture, index) => {
      const tsRendered = serializeFrontmatter(fixture.metadata, fixture.body);
      assert.equal(tsRendered, pyRendered[index]);
      const [pyMeta, pyBody] = JSON.parse(
        runPython(
          python,
          "import json,sys; from mem.notes import parse_frontmatter; m,b=parse_frontmatter(sys.stdin.read()); json.dump([m,b],sys.stdout,ensure_ascii=False)",
          { input: pyRendered[index] },
        ),
      ) as [FrontmatterMetadata, string];
      assert.deepEqual([pyMeta, pyBody], parseFrontmatter(tsRendered));
    });
  });

  it("shares .mem/ notes bidirectionally with Python NoteStore", (t) => {
    const python = resolvePython();
    const root = makeTempDir(t);
    const { store, notes } = makeNotes(root);

    const pyCreated = JSON.parse(
      runPython(
        python,
        [
          "import json, os, sys",
          "from mem.store import MemStore",
          "from mem.notes import NoteStore",
          "store = MemStore(os.environ['MEM_TEST_ROOT'])",
          "notes = NoteStore(store)",
          "a = notes.create('Python 中文笔记\\r\\n第二行', 'sess-py', source_events=['sess-py:evt_000001'], tags=['py', '中文, 标签'], status='unverified', note_id='note-20261203-0000aa')",
          "b = notes.create('Python verified note', 'sess-py', tags=['py'], status='verified', note_id='note-20261203-0000bb')",
          "notes.update(b.id, increment_use=True)",
          "json.dump({'a': a.to_dict(), 'b': notes.get(b.id).to_dict()}, sys.stdout, ensure_ascii=False)",
        ].join("\n"),
        { root },
      ),
    ) as { a: MemoryNote; b: MemoryNote };

    assert.deepEqual(notes.list(), [pyCreated.a, pyCreated.b]);
    assert.deepEqual(notes.get(pyCreated.a.id), pyCreated.a);

    const tsUpdated = notes.update(pyCreated.a.id, {
      status: "verified",
      sourceEvents: [...pyCreated.a.source_events, "sess-ts:evt_000001"],
      incrementUse: true,
    });
    const tsCreated = notes.create({
      body: 'TS 写入笔记\nWith "quotes" and [brackets]',
      sessionId: "sess-ts",
      tags: ["ts", "路线, 西边", 'quote "here"'],
      sourceEvents: ["sess-ts:evt_000001"],
      noteId: "note-20261203-0000cc",
    });

    const pyVerified = JSON.parse(
      runPython(
        python,
        [
          "import json, os, sys",
          "from mem.store import MemStore",
          "from mem.notes import NoteStore",
          "from mem.models import MemoryNote",
          "store = MemStore(os.environ['MEM_TEST_ROOT'])",
          "notes = NoteStore(store)",
          "listed = [n.to_dict() for n in notes.list()]",
          "verified = [n.to_dict() for n in notes.list(status='verified')]",
          "restored = MemoryNote.from_dict(notes.get('note-20261203-0000cc').to_dict()).to_dict()",
          "json.dump({'listed': listed, 'verified': verified, 'restored': restored}, sys.stdout, ensure_ascii=False)",
        ].join("\n"),
        { root },
      ),
    ) as { listed: MemoryNote[]; verified: MemoryNote[]; restored: MemoryNote };

    assert.deepEqual(pyVerified.listed, [tsUpdated, pyCreated.b, tsCreated]);
    assert.deepEqual(pyVerified.verified, [tsUpdated, pyCreated.b]);
    assert.deepEqual(pyVerified.restored, tsCreated);

    const rawPyNote = readFileSync(
      path.join(store.notesDir, `${pyCreated.b.id}.md`),
      "utf8",
    );
    assert.ok(rawPyNote.includes("use_count: 1"));
  });

  it("agrees with Python on \\u0085, \\u001c, and \\ufeff validation for NoteStore and MemoryNote", (t) => {
    const python = resolvePython();
    const root = makeTempDir(t);
    const { notes } = makeNotes(root);

    const cases = ["\u0085", "\u001c", "\u001d", "\u001e", "\u001f", "\ufeff", "\u0085 x \u001c", " \ufeff "];
    const baseNote = {
      id: "note-20261203-abcdef",
      session_id: "sess-1",
      body: "rule",
      status: "unverified",
      tags: [],
      source_events: [],
      use_count: 0,
      created_at: "2026-12-03T08:00:00.000000Z",
      updated_at: "2026-12-03T08:00:00.000000Z",
    };

    const pyResults = JSON.parse(
      runPython(
        python,
        [
          "import json, os, sys",
          "from mem.models import MemoryNote",
          "from mem.store import MemStore",
          "from mem.notes import NoteStore",
          "cases = json.load(sys.stdin)",
          "notes = NoteStore(MemStore(os.environ['MEM_TEST_ROOT']))",
          "out = []",
          "for i, s in enumerate(cases):",
          "    row = {}",
          "    for field in ('body', 'session_id', 'tags'):",
          "        try:",
          "            kwargs = {'body': 'ok', 'session_id': 'sess-1', 'note_id': f'py-{field}-{i}'}",
          "            kwargs[field] = [s] if field == 'tags' else s",
          "            notes.create(**kwargs)",
          "            row[field] = True",
          "        except ValueError:",
          "            row[field] = False",
          "    try:",
          "        MemoryNote(id='note-20261203-abcdef', session_id='sess-1', body=s)",
          "        row['model_body'] = True",
          "    except ValueError:",
          "        row['model_body'] = False",
          "    out.append(row)",
          "json.dump(out, sys.stdout)",
        ].join("\n"),
        { input: JSON.stringify(cases), root },
      ),
    ) as Array<{ body: boolean; session_id: boolean; tags: boolean; model_body: boolean }>;

    cases.forEach((value, index) => {
      const expected = pyResults[index];
      const attempt = (fn: () => unknown): boolean => {
        try {
          fn();
          return true;
        } catch (err) {
          assert.ok(err instanceof NoteError || err instanceof Error);
          return false;
        }
      };
      assert.equal(
        attempt(() => notes.create({ body: value, sessionId: "sess-1", noteId: `body-${index}` })),
        expected.body,
        `body ${JSON.stringify(value)}`,
      );
      assert.equal(
        attempt(() => validateMemoryNote({ ...baseNote, body: value })),
        expected.model_body,
        `model body ${JSON.stringify(value)}`,
      );
      assert.equal(
        attempt(() => notes.create({ body: "ok", sessionId: value, noteId: `sess-${index}` })),
        expected.session_id,
        `session_id ${JSON.stringify(value)}`,
      );
      assert.equal(
        attempt(() => notes.create({ body: "ok", sessionId: "sess-1", tags: [value], noteId: `tag-${index}` })),
        expected.tags,
        `tags ${JSON.stringify(value)}`,
      );
    });
  });
});
