import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { ContextManager } from "../../src/context.js";
import { runDream } from "../../src/dream.js";
import { ScriptedDreamer } from "../../src/llm/index.js";
import type { DreamRun } from "../../src/models.js";
import { NoteStore } from "../../src/notes.js";
import { MemStore } from "../../src/store.js";
import { TranscriptStore } from "../../src/transcripts.js";
import {
  INDEX_HTML_PATH,
  buildContentSecurityPolicy,
  createServer,
  type MemDashboardServer,
} from "../../src/web.js";
import { WikiStore } from "../../src/wiki.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

function makeTempDir(t: TestContext): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "mem-web-test-")));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function seedStore(root: string): Promise<{ store: MemStore; run: DreamRun }> {
  const store = new MemStore(root);
  const transcripts = new TranscriptStore(store);
  const notes = new NoteStore(store);
  const wiki = new WikiStore(store);

  const e1 = transcripts.append("sess-1", "user", "message", "Where is the PokeCenter?");
  const e2 = transcripts.append(
    "sess-1",
    "assistant",
    "message",
    "Walking out of the PokeCenter at the WEST entrance <script>alert('xss')</script>",
  );
  const e3 = transcripts.append(
    "sess-1",
    "system",
    "feedback",
    "Ground truth correction",
    {
      correction: {
        contains: "east side",
        replace_with: "west side",
        reason: "West entrance verified",
      },
    },
  );
  transcripts.append("sess-2", "user", "message", "Always cite sources.");

  const routeNote = notes.create({
    body: "PokeCenter is on the east side <img src=x onerror=alert(1)>",
    sessionId: "sess-1",
    sourceEvents: [`sess-1:${e1.id}`, `sess-1:${e2.id}`],
    tags: ["route"],
  });
  notes.create({
    body: "Always cite sources.",
    sessionId: "sess-2",
    sourceEvents: ["sess-2:evt_000001"],
    tags: ["policy"],
    status: "verified",
  });

  wiki.upsert({
    slug: "alpha",
    title: "Alpha Topic",
    body: "# Alpha\n\nLinks to [[beta]].",
    sourceNotes: [routeNote.id],
    sourceEvents: [`sess-1:${e3.id}`],
  });
  wiki.upsert({
    slug: "beta",
    title: "Beta Topic",
    body: "# Beta\n\nBack to [[alpha|Alpha page]].",
  });
  new ContextManager(store).write("# Memory Index\n\n- Legacy entry before dream\n");

  const run = await runDream(store, new ScriptedDreamer());
  wiki.upsert({
    slug: "alpha",
    title: "Alpha Topic",
    body: "# Alpha\n\nLinks to [[beta]] and [[missing-page]].",
    sourceNotes: [routeNote.id],
    sourceEvents: [`sess-1:${e3.id}`],
  });
  return { store, run };
}

async function startDashboard(
  t: TestContext,
  store: MemStore,
): Promise<{ server: MemDashboardServer; baseUrl: string }> {
  const server = createServer(store, { host: "127.0.0.1", port: 0 });
  t.after(async () => {
    if (server.listening) {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    }
  });
  if (!server.listening) {
    await once(server, "listening");
  }
  const address = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

function assertSecurityHeaders(headers: Headers): void {
  assert.equal(headers.get("x-content-type-options"), "nosniff");
  const csp = headers.get("content-security-policy") ?? "";
  assert.ok(csp.includes("default-src 'none'"), csp);
  assert.ok(csp.includes("script-src 'sha256-"), csp);
  assert.ok(csp.includes("style-src 'sha256-"), csp);
  assert.ok(csp.includes("connect-src 'self'"), csp);
  assert.ok(csp.includes("frame-ancestors 'none'"), csp);
  assert.ok(csp.includes("base-uri 'none'"), csp);
  assert.ok(!csp.includes("'unsafe-inline'"), csp);
  assert.ok(!csp.includes("'unsafe-eval'"), csp);
  assert.equal(headers.get("x-frame-options"), "DENY");
  assert.equal(headers.get("referrer-policy"), "no-referrer");
  assert.equal(headers.get("cache-control"), "no-store");
}

function treeBytes(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        result[path.relative(root, full).split(path.sep).join("/")] = fs.readFileSync(full).toString("base64");
      }
    }
  };
  walk(root);
  return result;
}

function resolvePython(): string | null {
  const candidates = [
    process.env.PYTHON,
    path.join(REPO_ROOT, ".venv", "bin", "python3"),
    path.join(REPO_ROOT, "python", ".venv", "bin", "python3"),
    "python3",
    "/opt/homebrew/bin/python3",
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    const probe = spawnSync(
      candidate,
      ["-c", "import sys; assert sys.version_info >= (3, 11); import mem.web"],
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
  return null;
}

describe("mem web dashboard", () => {
  it("serves self-contained HTML at / and /index.html with strict hash CSP and security headers", async (t) => {
    const root = makeTempDir(t);
    const { store } = await seedStore(root);
    const { server, baseUrl } = await startDashboard(t, store);

    for (const route of ["/", "/index.html"]) {
      const res = await fetch(`${baseUrl}${route}`);
      const html = await res.text();
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
      assertSecurityHeaders(res.headers);
      assert.equal(res.headers.get("content-security-policy"), buildContentSecurityPolicy(html));
      assert.ok(html.includes("<!DOCTYPE html>"));
      assert.ok(html.includes("<title>Mem — Agent Memory Observatory</title>"));
      for (const sectionId of [
        "overview-cards",
        "memory-viewer",
        "wiki-graph",
        "wiki-reader",
        "notes",
        "notes-tabs",
        "notes-list",
        "transcript-timeline",
        "dream-run-list",
        "dream-run-detail",
      ]) {
        assert.ok(html.includes(`id="${sectionId}"`), sectionId);
      }
      assert.ok(html.includes('href="#notes"'));
      assert.ok(!/\son[a-z]+\s*=/i.test(html));
      assert.ok(!/\sstyle\s*=/i.test(html));
      assert.ok(!/(?:src|href)\s*=\s*['"]https?:\/\//i.test(html));
      assert.ok(!html.includes("innerHTML"));
      assert.ok(!html.includes("outerHTML"));
      assert.ok(!html.includes("insertAdjacentHTML"));
      assert.ok(!/backdrop-filter/i.test(html));
      assert.ok(!/radial-gradient/i.test(html));
      assert.equal(html, fs.readFileSync(INDEX_HTML_PATH, "utf8"));
    }

    const expectedCsp = buildContentSecurityPolicy(fs.readFileSync(INDEX_HTML_PATH, "utf8"));
    assert.equal(server.contentSecurityPolicy, expectedCsp);
  });

  it("keeps dashboard script syntactically valid and typography >= 13px without visual slop", (t) => {
    const html = fs.readFileSync(INDEX_HTML_PATH, "utf8");
    assert.ok(html.includes('id="notes"'));
    assert.ok(html.includes('href="#notes"'));
    assert.ok(!html.includes("innerHTML"));
    assert.ok(!html.includes("outerHTML"));
    assert.ok(!html.includes("insertAdjacentHTML"));
    assert.ok(!/\sstyle\s*=/i.test(html));
    assert.ok(!/\son[a-z]+\s*=/i.test(html));
    assert.ok(!/backdrop-filter/i.test(html));
    assert.ok(!/radial-gradient/i.test(html));

    const styleBlocks = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)];
    assert.equal(styleBlocks.length, 1);
    const css = styleBlocks[0]![1]!;
    for (const match of css.matchAll(/font-size\s*:\s*([0-9.]+)px/gi)) {
      const size = Number(match[1]);
      assert.ok(size >= 13, `Expected font-size >= 13px, got ${match[0]}`);
    }

    const scriptBlocks = [...html.matchAll(/<script(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi)];
    assert.equal(scriptBlocks.length, 1);
    const tempDir = makeTempDir(t);
    const scriptPath = path.join(tempDir, "dashboard.js");
    fs.writeFileSync(scriptPath, scriptBlocks[0]![1]!, "utf8");
    const check = spawnSync(process.execPath, ["--check", scriptPath], { encoding: "utf8" });
    assert.equal(check.status, 0, check.stderr);
  });

  it("builds hash-based CSP for inline blocks and ignores external scripts", () => {
    const empty = buildContentSecurityPolicy("<html><head></head><body></body></html>");
    assert.ok(empty.includes("script-src 'none'"));
    assert.ok(empty.includes("style-src 'none'"));

    const html =
      '<script src="https://cdn.example/app.js"></script>' +
      "<SCRIPT>console.log('hi');</SCRIPT>" +
      "<style>.a { color: red; }</style>";
    const csp = buildContentSecurityPolicy(html);
    const scriptHash = createHashBase64("console.log('hi');");
    const styleHash = createHashBase64(".a { color: red; }");
    assert.ok(csp.includes(`script-src 'sha256-${scriptHash}'`));
    assert.ok(csp.includes(`style-src 'sha256-${styleHash}'`));
    assert.ok(!csp.includes("cdn.example"));
  });

  it("returns Python-identical JSON shapes across all five API endpoints", async (t) => {
    const root = makeTempDir(t);
    const { store, run } = await seedStore(root);
    const { baseUrl } = await startDashboard(t, store);

    const overviewRes = await fetch(`${baseUrl}/api/overview`);
    const overview = (await overviewRes.json()) as Record<string, any>;
    assert.equal(overviewRes.status, 200);
    assert.equal(overviewRes.headers.get("content-type"), "application/json; charset=utf-8");
    assertSecurityHeaders(overviewRes.headers);
    assert.equal(overview.root, store.root);
    assert.equal(overview.mem_dir, store.memDir);
    assert.equal(overview.schema_version, 1);
    assert.equal(overview.prompt_profile, "minimal");
    assert.deepEqual(overview.counts, { transcripts: 4, sessions: 2, notes: 2, wiki: 4, runs: 1 });
    assert.equal(overview.memory.within_budget, true);
    assert.equal(overview.memory.max_context_lines, 200);
    assert.equal(overview.memory.max_context_bytes, 25600);
    assert.equal(overview.memory_md, run.after_memory_md);
    assert.deepEqual(overview.broken_links, []);
    assert.deepEqual(overview.dangling_links, [{ source: "alpha", target: "missing-page" }]);
    assert.equal(overview.borges_warning, false);
    assert.equal(overview.borges_ratio_warn, 0.8);
    assert.equal(overview.last_dream_run.run_id, run.run_id);

    const transcriptsRes = await fetch(`${baseUrl}/api/transcripts`);
    const transcripts = (await transcriptsRes.json()) as Record<string, any>;
    assert.equal(transcriptsRes.status, 200);
    assertSecurityHeaders(transcriptsRes.headers);
    assert.equal(transcripts.stats.sessions, 2);
    assert.equal(transcripts.stats.events, 4);
    assert.deepEqual(
      transcripts.sessions.map((s: any) => s.session_id),
      ["sess-1", "sess-2"],
    );
    assert.equal(transcripts.sessions[0].event_count, 3);
    assert.equal(transcripts.sessions[0].chain_valid, true);
    assert.equal(transcripts.sessions[0].events[0].id, "evt_000001");
    assert.equal(transcripts.sessions[0].events[0].hash.length, 64);
    assert.ok(transcripts.sessions[0].events[1].content.includes("<script>alert('xss')</script>"));

    const notesRes = await fetch(`${baseUrl}/api/notes`);
    const notes = (await notesRes.json()) as Record<string, any>;
    assert.equal(notesRes.status, 200);
    assertSecurityHeaders(notesRes.headers);
    assert.equal(notes.total, 2);
    assert.equal(notes.notes.length, 2);
    for (const note of notes.notes) {
      assert.ok(note.id.startsWith("note-"));
      assert.ok(["verified", "unverified", "stale"].includes(note.status));
      assert.ok(Array.isArray(note.source_events));
    }

    const wikiRes = await fetch(`${baseUrl}/api/wiki`);
    const wiki = (await wikiRes.json()) as Record<string, any>;
    assert.equal(wikiRes.status, 200);
    assertSecurityHeaders(wikiRes.headers);
    const slugs = new Set(wiki.pages.map((p: any) => p.slug));
    assert.ok(slugs.has("alpha") && slugs.has("beta"));
    assert.ok(wiki.graph.edges.some((e: any) => e.source === "alpha" && e.target === "beta"));
    assert.ok(wiki.graph.edges.some((e: any) => e.source === "beta" && e.target === "alpha"));
    assert.deepEqual(wiki.dangling_links, [{ source: "alpha", target: "missing-page" }]);
    assert.equal(wiki.bloat_check.borges_warning, false);

    const runsRes = await fetch(`${baseUrl}/api/runs`);
    const runs = (await runsRes.json()) as Record<string, any>;
    assert.equal(runsRes.status, 200);
    assertSecurityHeaders(runsRes.headers);
    assert.equal(runs.total, 1);
    assert.equal(runs.runs[0].run_id, run.run_id);
    assert.equal(runs.runs[0].status, "completed");
    assert.equal(runs.runs[0].before_memory_md, "# Memory Index\n\n- Legacy entry before dream\n");
    assert.equal(runs.runs[0].after_memory_md, run.after_memory_md);
    assert.deepEqual(
      runs.runs[0].stages.map((s: any) => s.name),
      ["audit", "consolidate", "curate"],
    );
    assert.equal(runs.runs[0].counts.notes_corrected, 1);
    assert.equal(runs.runs[0].snapshot_id, run.run_id);

    const python = resolvePython();
    if (python !== null) {
      const script = [
        "import json, sys",
        "from pathlib import Path",
        "from mem.store import MemStore",
        "from mem.web import _build_overview, _build_transcripts, _build_notes, _build_wiki, _build_runs, build_content_security_policy, INDEX_HTML_PATH",
        "store = MemStore(Path(sys.argv[1]))",
        "print(json.dumps({",
        "  'overview': _build_overview(store),",
        "  'transcripts': _build_transcripts(store),",
        "  'notes': _build_notes(store),",
        "  'wiki': _build_wiki(store),",
        "  'runs': _build_runs(store),",
        "  'csp': build_content_security_policy(INDEX_HTML_PATH.read_text(encoding='utf-8')),",
        "}))",
      ].join("\n");
      const proc = spawnSync(python, ["-c", script, fs.realpathSync(root)], {
        cwd: REPO_ROOT,
        env: { ...process.env, PYTHONPATH: path.join(REPO_ROOT, "python", "src") },
        encoding: "utf8",
      });
      assert.equal(proc.status, 0, proc.stderr);
      const py = JSON.parse(proc.stdout) as Record<string, unknown>;
      assert.deepEqual(overview, py.overview);
      assert.deepEqual(transcripts, py.transcripts);
      assert.deepEqual(notes, py.notes);
      assert.deepEqual(wiki, py.wiki);
      assert.deepEqual(runs, py.runs);
      assert.equal(serverCspFromResponse(overviewRes), py.csp);
    }
  });

  it("strips query strings and returns 404 with security headers for unknown paths", async (t) => {
    const root = makeTempDir(t);
    const { store } = await seedStore(root);
    const { baseUrl } = await startDashboard(t, store);

    const ok = await fetch(`${baseUrl}/api/notes?status=verified&x=1#frag`);
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as any).total, 2);

    for (const pathname of [
      "/nope",
      "/api",
      "/api/unknown",
      "/api/notes/note-1",
      "/../pyproject.toml",
      "/web/index.html",
      "/%2e%2e/package.json",
    ]) {
      const res = await fetch(`${baseUrl}${pathname}`);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(res.status, 404, pathname);
      assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
      assertSecurityHeaders(res.headers);
      assert.equal(typeof body.error, "string");
      assert.ok((body.error as string).startsWith("Not found: "));
    }
  });

  it("returns 405 with Allow: GET and security headers for every non-GET method", async (t) => {
    const root = makeTempDir(t);
    const { store } = await seedStore(root);
    const { baseUrl } = await startDashboard(t, store);

    for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD"]) {
      for (const pathname of ["/", "/api/overview", "/api/wiki", "/nope"]) {
        const res = await fetch(`${baseUrl}${pathname}`, {
          method,
          ...(method === "HEAD" ? {} : { body: "{}" }),
        });
        const raw = await res.text();
        assert.equal(res.status, 405, `${method} ${pathname}`);
        assert.equal(res.headers.get("allow"), "GET");
        assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
        assertSecurityHeaders(res.headers);
        if (method === "HEAD") {
          assert.equal(raw, "");
          assert.ok(Number(res.headers.get("content-length")) > 0);
        } else {
          const parsed = JSON.parse(raw) as { error: string };
          assert.ok(parsed.error.includes("read-only"));
        }
      }
    }
  });

  it("never interpolates XSS payloads into HTML and leaves the store byte-for-byte unchanged", async (t) => {
    const root = makeTempDir(t);
    const { store } = await seedStore(root);
    const { baseUrl } = await startDashboard(t, store);
    new NoteStore(store).create({
      body: "<svg onload=alert(1)>",
      sessionId: "sess-2",
      tags: ["xss"],
    });

    const before = treeBytes(store.memDir);
    for (const pathname of ["/", "/api/overview", "/api/transcripts", "/api/notes", "/api/wiki", "/api/runs"]) {
      const res = await fetch(`${baseUrl}${pathname}`);
      assert.equal(res.status, 200);
      if (pathname === "/") {
        const html = await res.text();
        assertSecurityHeaders(res.headers);
        assert.ok(!html.includes("<svg onload=alert(1)>"));
        assert.ok(!html.includes("<script>alert('xss')</script>"));
      } else {
        await res.text();
      }
    }
    const post = await fetch(`${baseUrl}/api/notes`, { method: "POST", body: '{"body":"mutate"}' });
    assert.equal(post.status, 405);
    await post.text();

    assert.deepEqual(treeBytes(store.memDir), before);
  });

  it("returns 500 with security headers when the underlying store cannot be read", async (t) => {
    const root = makeTempDir(t);
    const store = new MemStore(root);
    const { baseUrl } = await startDashboard(t, store);
    fs.writeFileSync(store.configPath, "{not-json", "utf8");

    const res = await fetch(`${baseUrl}/api/overview`);
    const body = (await res.json()) as { error: string };
    assert.equal(res.status, 500);
    assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
    assertSecurityHeaders(res.headers);
    assert.ok(body.error.startsWith("Failed to read store: "));
  });

  it("validates constructor arguments, supports indexPath override and idempotent listen()", async (t) => {
    const root = makeTempDir(t);
    const store = new MemStore(root);
    for (const badPort of [-1, 65536, true, "8765", 1.5, Number.NaN]) {
      assert.throws(
        () => createServer(store, { port: badPort as number }),
        /port must be an integer between 0 and 65535/,
      );
    }
    assert.throws(() => createServer({} as MemStore), /store must be a MemStore/);
    assert.throws(
      () => createServer(store, { indexPath: path.join(root, "missing.html") }),
      /Dashboard HTML not found at/,
    );

    const customHtml = "<!DOCTYPE html><html><head><style>body{margin:0}</style></head><body>custom</body></html>";
    const customPath = path.join(root, "custom.html");
    fs.writeFileSync(customPath, customHtml, "utf8");
    const server = createServer(store, { host: "127.0.0.1", port: 0, indexPath: customPath });
    t.after(() => {
      if (server.listening) {
        server.closeAllConnections();
        server.close();
      }
    });
    await new Promise<void>((resolve) => {
      server.listen(() => resolve());
    });
    const address = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${address.port}/`);
    assert.equal(await res.text(), customHtml);
    assert.equal(
      res.headers.get("content-security-policy"),
      buildContentSecurityPolicy(customHtml),
    );
    assert.equal(INDEX_HTML_PATH, path.join(REPO_ROOT, "web", "index.html"));

    const distWeb = (await import(pathToFileURL(path.join(REPO_ROOT, "dist", "web.js")).href)) as {
      INDEX_HTML_PATH: string;
    };
    assert.equal(distWeb.INDEX_HTML_PATH, path.join(REPO_ROOT, "web", "index.html"));
  });
});

function createHashBase64(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("base64");
}

function serverCspFromResponse(res: Response): string | null {
  return res.headers.get("content-security-policy");
}
