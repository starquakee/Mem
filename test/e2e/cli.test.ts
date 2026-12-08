import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { before, describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const CLI_PATH = path.join(REPO_ROOT, "dist", "cli.js");

function makeTempDir(t: TestContext): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "mem-cli-e2e-")));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runMem(
  args: readonly string[],
  options: { cwd: string; env?: Record<string, string | undefined> },
): RunResult {
  const env: Record<string, string | undefined> = { ...process.env, ...options.env };
  delete env.OPENAI_API_KEY;
  const proc = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: options.cwd,
    env: env as Record<string, string>,
    encoding: "utf8",
    timeout: 120_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (proc.error) {
    throw proc.error;
  }
  return { status: proc.status, stdout: proc.stdout, stderr: proc.stderr };
}

function runOk(
  args: readonly string[],
  options: { cwd: string; env?: Record<string, string | undefined> },
): RunResult {
  const result = runMem(args, options);
  assert.equal(result.status, 0, `mem ${args.join(" ")} failed:\n${result.stderr}\n${result.stdout}`);
  return result;
}

function runJson<T = Record<string, any>>(args: readonly string[], cwd: string): T {
  const result = runOk([...args, "--json"], { cwd });
  return JSON.parse(result.stdout) as T;
}

function assertCleanError(result: RunResult, pattern?: RegExp): void {
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /mem: error:/);
  assert.ok(!result.stderr.includes("    at "), `unexpected stack trace: ${result.stderr}`);
  if (pattern !== undefined) {
    assert.match(result.stderr, pattern);
  }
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

before(() => {
  if (!fs.existsSync(CLI_PATH)) {
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    const build = spawnSync(npm, ["run", "build"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 120_000,
    });
    assert.equal(build.status, 0, `npm run build failed:\n${build.stderr}\n${build.stdout}`);
  }
  assert.ok(fs.existsSync(CLI_PATH));
  const firstLine = fs.readFileSync(CLI_PATH, "utf8").split("\n")[0];
  assert.equal(firstLine, "#!/usr/bin/env node");
});

describe("mem CLI subprocess workflows", () => {
  it("runs init -> log -> note add/list -> dream -> context -> status -> search -> rollback", (t) => {
    const root = makeTempDir(t);

    const init = runOk(["init"], { cwd: root });
    assert.match(init.stdout, /Initialized memory store at .*\.mem \(schema v1\)/);
    assert.ok(fs.existsSync(path.join(root, ".mem", "manifest.json")));

    const e1 = runOk(
      [
        "log",
        "sess-1",
        "--role",
        "assistant",
        "--kind",
        "message",
        "--content",
        "The PokeCenter is on the east side.",
      ],
      { cwd: root },
    );
    assert.match(e1.stdout, /Logged sess-1:evt_000001 \(seq=1, hash=[0-9a-f]{12}…\)/);

    const e2 = runOk(
      [
        "log",
        "sess-1",
        "--role",
        "user",
        "--kind",
        "feedback",
        "--content",
        "Correction: east side -> west side",
        "--metadata",
        JSON.stringify({
          correction: {
            contains: "east side",
            replace_with: "west side",
            reason: "Ledge blocks return",
          },
        }),
      ],
      { cwd: root },
    );
    assert.match(e2.stdout, /sess-1:evt_000002/);

    const added = runJson<{ id: string; tags: string[]; status: string }>(
      [
        "note",
        "add",
        "--session",
        "sess-1",
        "--body",
        "The PokeCenter is on the east side.",
        "--tags",
        "pokemon,route",
        "--tags",
        "route, mt-moon ",
        "--source",
        "sess-1:evt_000001",
      ],
      root,
    );
    assert.match(added.id, /^note-\d{8}-[0-9a-f]{6}$/);
    assert.deepEqual(added.tags, ["pokemon", "route", "mt-moon"]);
    assert.equal(added.status, "unverified");

    const emptyFiltered = runOk(["note", "list"], { cwd: root });
    assert.match(emptyFiltered.stdout, new RegExp(`${added.id} \\[unverified\\] uses=0 tags=pokemon,route,mt-moon — The PokeCenter is on the east side.`));
    const noVerified = runOk(["note", "list", "--status", "verified"], { cwd: root });
    assert.equal(noVerified.stdout, "No notes found.\n");

    const dreamText = runOk(["dream", "--provider", "scripted"], { cwd: root });
    const firstRunMatch = /Dream run (run-\d{8}-\d{6}-[0-9a-f]{6}): completed/.exec(dreamText.stdout);
    assert.ok(firstRunMatch !== null, dreamText.stdout);
    const firstRunId = firstRunMatch[1];
    assert.match(dreamText.stdout, /Stage audit: checked=1 corrected=1/);
    assert.match(dreamText.stdout, /Stage consolidate: pages_upserted=1 notes_archived=1 links_repaired=0/);
    assert.match(dreamText.stdout, /Stage curate: candidates=1 promoted=1 demoted=0/);
    assert.match(dreamText.stdout, /Rollback: mem rollback run-/);

    const secondDream = runJson<{
      run_id: string;
      status: string;
      snapshot_id: string;
      stages: Array<{ name: string; corrected?: number }>;
    }>(["dream", "--provider", "scripted"], root);
    const runId = secondDream.run_id;
    assert.equal(secondDream.status, "completed");
    assert.equal(secondDream.snapshot_id, runId);
    assert.deepEqual(
      secondDream.stages.map((stage) => stage.name),
      ["audit", "consolidate", "curate"],
    );
    assert.ok(fs.existsSync(path.join(root, ".mem", "snapshots", runId, "MEMORY.md")));
    assert.ok(fs.existsSync(path.join(root, ".mem", "runs", `${runId}.json`)));

    const context = runOk(["context"], { cwd: root });
    assert.match(context.stdout, /\[\[pokemon\]\]/);
    assert.match(context.stdout, /west side/);
    assert.ok(!context.stdout.includes("east side"));
    assert.match(context.stderr, /MEMORY.md: \d+\/200 lines, \d+\/25600 bytes, ~\d+ tokens/);

    const contextJson = runJson<{ memory_md: string; budget: { within_budget: boolean } }>(
      ["context"],
      root,
    );
    assert.equal(contextJson.budget.within_budget, true);
    assert.match(contextJson.memory_md, /west side/);

    const status = runJson<{
      counts: Record<string, number>;
      memory: { within_budget: boolean };
      borges_warning: boolean;
      dangling_links: unknown[];
      last_dream_run: { run_id: string; status: string };
    }>(["status"], root);
    assert.equal(status.counts.transcripts, 2);
    assert.equal(status.counts.sessions, 1);
    assert.equal(status.counts.notes, 1);
    assert.ok(status.counts.wiki >= 1);
    assert.equal(status.counts.runs, 2);
    assert.equal(status.memory.within_budget, true);
    assert.equal(status.borges_warning, false);
    assert.deepEqual(status.dangling_links, []);
    assert.equal(status.last_dream_run.run_id, runId);
    assert.equal(status.last_dream_run.status, "completed");

    const statusText = runOk(["status"], { cwd: root });
    assert.match(statusText.stdout, /Store: .*\.mem \(schema v1\)/);
    assert.match(statusText.stdout, /MEMORY.md: .* \[ok\]/);
    assert.match(statusText.stdout, /Last dream run: .* \[completed\] at /);

    const rollbackSecond = runOk(["rollback", runId], { cwd: root });
    assert.match(
      rollbackSecond.stdout,
      new RegExp(`Rolled back dream run ${runId} \\(snapshot ${runId}, at .+\\)`),
    );
    const statusAfterSecond = runJson<{
      counts: { wiki: number };
      last_dream_run: { run_id: string; status: string };
    }>(["status"], root);
    assert.ok(statusAfterSecond.counts.wiki >= 1);
    assert.equal(statusAfterSecond.last_dream_run.run_id, runId);
    assert.equal(statusAfterSecond.last_dream_run.status, "rolled_back");

    const rollbackFirst = runJson<{ run_id: string; status: string }>(["rollback", firstRunId], root);
    assert.equal(rollbackFirst.status, "rolled_back");
    assert.equal(
      fs.readFileSync(path.join(root, ".mem", "MEMORY.md"), "utf8"),
      "# Memory Index\n",
    );
    const restoredNotes = runJson<Array<{ body: string; status: string }>>(["note", "list"], root);
    assert.equal(restoredNotes[0].body, "The PokeCenter is on the east side.");
    assert.equal(restoredNotes[0].status, "unverified");
    const statusAfter = runJson<{ counts: { wiki: number }; last_dream_run: { status: string } }>(
      ["status"],
      root,
    );
    assert.equal(statusAfter.counts.wiki, 0);
    assert.equal(statusAfter.last_dream_run.status, "rolled_back");

    const search = runJson<Array<{ doc_id: string; layer: string }>>(["search", "PokeCenter"], root);
    assert.ok(search.some((item) => item.doc_id === `note:${added.id}`));
    assert.ok(search.every((item) => item.layer !== "transcript"));

    const searchText = runOk(["search", "PokeCenter"], { cwd: root });
    assert.match(searchText.stdout, /note:note-\d{8}-[0-9a-f]{6} \[note\] score=\d+\.\d{4} — /);
    assert.match(searchText.stdout, /sources: sess-1:evt_000001/);
    const noResults = runOk(["search", "zzzznotfound"], { cwd: root });
    assert.equal(noResults.stdout, "No results.\n");

    const withTx = runJson<Array<{ layer: string }>>(
      [
        "search",
        "PokeCenter",
        "--include-transcripts",
        "--no-expand",
        "--limit",
        "5",
        "--max-tokens",
        "200",
      ],
      root,
    );
    assert.ok(withTx.some((item) => item.layer === "transcript"));
  });

  it("excludes archived stale notes in mem search by default and includes them with --include-stale", (t) => {
    const root = makeTempDir(t);
    runOk(["init"], { cwd: root });
    runOk(
      [
        "log",
        "sess-1",
        "--role",
        "assistant",
        "--kind",
        "message",
        "--content",
        "PokeCenter is on the west side of Mt. Moon.",
      ],
      { cwd: root },
    );
    const added = runJson<{ id: string }>(
      [
        "note",
        "add",
        "--session",
        "sess-1",
        "--body",
        "PokeCenter is on the west side of Mt. Moon.",
        "--status",
        "verified",
        "--tags",
        "mt-moon",
        "--source",
        "sess-1:evt_000001",
      ],
      root,
    );
    runOk(["dream", "--provider", "scripted"], { cwd: root });

    const defaultHits = runJson<Array<{ doc_id: string; layer: string }>>(
      ["search", "PokeCenter Mt. Moon"],
      root,
    );
    assert.deepEqual(
      defaultHits.map((hit) => hit.doc_id),
      ["wiki:mt-moon"],
    );

    const staleHits = runJson<Array<{ doc_id: string; layer: string }>>(
      ["search", "PokeCenter Mt. Moon", "--include-stale"],
      root,
    );
    assert.deepEqual(
      new Set(staleHits.map((hit) => hit.doc_id)),
      new Set(["wiki:mt-moon", `note:${added.id}`]),
    );

    const searchHelp = runOk(["search", "--help"], { cwd: root });
    assert.match(searchHelp.stdout, /--include-stale/);
    assertCleanError(
      runMem(["search", "PokeCenter", "--include-stale=true"], { cwd: root }),
      /--include-stale/,
    );
  });

  it("runs demo scenarios via CLI in JSON and human-readable modes", (t) => {
    const jsonRoot = makeTempDir(t);
    const demo = runJson<{
      scenario: string;
      passed: boolean;
      scenarios: Record<string, { passed: boolean }>;
      store: { notes: number; memory_md: { within_budget: boolean; lines: number } };
    }>(["demo", "--scenario", "all"], jsonRoot);
    assert.equal(demo.scenario, "all");
    assert.equal(demo.passed, true);
    assert.equal(demo.scenarios["mt-moon"].passed, true);
    assert.equal(demo.scenarios["continual-learning"].passed, true);
    assert.equal(demo.store.notes, 327);
    assert.equal(demo.store.memory_md.within_budget, true);
    assert.equal(demo.store.memory_md.lines, 34);

    const textRoot = makeTempDir(t);
    const text = runOk(["demo", "--scenario", "mt-moon"], { cwd: textRoot });
    assert.match(text.stdout, /^Demo scenario: mt-moon\n/);
    assert.match(text.stdout, /  scenario: mt-moon\n/);
    assert.match(text.stdout, /  passed: true\n/);
    assert.ok(!text.stdout.includes("continual-learning"));
  });

  it("accepts --root and --json before or after subcommands, via symlinks, and from cwd", (t) => {
    const workspace = makeTempDir(t);
    const elsewhere = path.join(workspace, "elsewhere");
    const target = path.join(workspace, "target");
    fs.mkdirSync(elsewhere);
    fs.mkdirSync(target);

    runOk(["--root", target, "init"], { cwd: elsewhere });
    runOk(["init", "--root", target], { cwd: elsewhere });
    runOk(["--root", target, "init", "--json"], { cwd: elsewhere });
    runOk(["--json", "status", "--root", target], { cwd: elsewhere });
    const added = runJson<{ id: string }>(
      ["note", "--root", target, "add", "--session", "s1", "--body", "root placement"],
      elsewhere,
    );
    assert.match(added.id, /^note-/);
    assert.ok(fs.existsSync(path.join(target, ".mem")));
    assert.ok(!fs.existsSync(path.join(elsewhere, ".mem")));

    const linkDir = path.join(workspace, "bin");
    fs.mkdirSync(linkDir);
    const symlinkCli = path.join(linkDir, "mem");
    fs.symlinkSync(CLI_PATH, symlinkCli);
    const viaLink = spawnSync(process.execPath, [symlinkCli, "--root", target, "status", "--json"], {
      cwd: elsewhere,
      encoding: "utf8",
    });
    assert.equal(viaLink.status, 0, viaLink.stderr);
    assert.equal((JSON.parse(viaLink.stdout) as { root: string }).root, target);

    const viaCwd = runJson<{ root: string; counts: { notes: number } }>(["status"], target);
    assert.equal(viaCwd.root, target);
    assert.equal(viaCwd.counts.notes, 1);
  });

  it("reports clean stderr errors and non-zero exit codes on invalid inputs", (t) => {
    const root = makeTempDir(t);
    runOk(["init"], { cwd: root });

    assertCleanError(
      runMem(
        ["log", "s1", "--role", "user", "--kind", "message", "--content", "hi", "--metadata", "{not-json"],
        { cwd: root },
      ),
      /--metadata must be valid JSON/,
    );
    assertCleanError(
      runMem(
        ["log", "s1", "--role", "user", "--kind", "message", "--content", "hi", "--metadata", "[1, 2]"],
        { cwd: root },
      ),
      /JSON object/,
    );
    assertCleanError(
      runMem(["log", "s1", "--role", "robot", "--kind", "message", "--content", "hi"], { cwd: root }),
      /--role: invalid choice/,
    );
    assertCleanError(
      runMem(["log", "../evil", "--role", "user", "--kind", "message", "--content", "hi"], { cwd: root }),
      /session_id/,
    );
    assertCleanError(runMem(["rollback", "run-20990101-000000"], { cwd: root }), /Snapshot/);
    assertCleanError(runMem(["dream", "--provider", "openai"], { cwd: root }), /OPENAI_API_KEY/);
    assertCleanError(runMem(["serve", "--port", "70000"], { cwd: root }), /--port/);
    assertCleanError(runMem(["unknown-cmd"], { cwd: root }), /invalid choice/);
    assertCleanError(runMem(["log", "s1"], { cwd: root }), /required/);
    assertCleanError(runMem(["note"], { cwd: root }));
    const mcpEof = runMem(["mcp"], { cwd: root });
    assert.equal(mcpEof.status, 0, mcpEof.stderr);
    assert.equal(mcpEof.stdout, "", "mcp mode must never write diagnostics to stdout");
    assert.equal(mcpEof.stderr, "");

    const mcpResult = runMem(["--root", root, "mcp"], { cwd: root });
    assert.equal(mcpResult.status, 0, mcpResult.stderr);
    assert.equal(mcpResult.stdout, "", "mcp mode must never write diagnostics to stdout");
    assert.equal(mcpResult.stderr, "");

    const mcpWithProvider = runMem(["--root", root, "mcp", "--provider", "scripted"], { cwd: root });
    assert.equal(mcpWithProvider.status, 0, mcpWithProvider.stderr);
    assert.equal(mcpWithProvider.stdout, "", "mcp mode must never write diagnostics to stdout");
    assert.equal(mcpWithProvider.stderr, "");

    const mcpHelp = runOk(["mcp", "--help"], { cwd: root });
    assert.match(mcpHelp.stdout, /--provider/);

    const mcpBadProvider = runMem(["mcp", "--provider", "foo"], { cwd: root });
    assert.equal(mcpBadProvider.status, 2);
    assertCleanError(mcpBadProvider, /--provider: invalid choice/);

    const overBudget = "# Memory Index\n" + Array.from({ length: 250 }, (_, i) => `- line ${i}\n`).join("");
    fs.writeFileSync(path.join(root, ".mem", "MEMORY.md"), overBudget, "utf8");
    assertCleanError(runMem(["context"], { cwd: root }), /over budget/);
    const ctxJson = runMem(["context", "--json"], { cwd: root });
    assertCleanError(ctxJson, /over budget/);
    assert.equal((JSON.parse(ctxJson.stdout) as { budget: { within_budget: boolean } }).budget.within_budget, false);

    fs.writeFileSync(
      path.join(root, ".mem", "manifest.json"),
      '{"schema_version": 99, "created_at": "x"}',
      "utf8",
    );
    assertCleanError(runMem(["status"], { cwd: root }), /schema_version/);
  });

  it("leaves the live store untouched when dream lock acquisition fails", (t) => {
    const root = makeTempDir(t);
    runOk(["init"], { cwd: root });
    runOk(["log", "s1", "--role", "user", "--kind", "message", "--content", "fact"], { cwd: root });
    runOk(["note", "add", "--session", "s1", "--body", "unverified fact", "--tags", "general"], {
      cwd: root,
    });
    const before = treeBytes(path.join(root, ".mem"));
    const lockPath = path.join(root, ".mem", ".dream.lock");
    fs.writeFileSync(
      lockPath,
      `${JSON.stringify({ pid: process.pid, created_at: new Date().toISOString() })}\n`,
      "utf8",
    );

    assertCleanError(runMem(["dream"], { cwd: root }), /lockfile/);
    fs.unlinkSync(lockPath);
    assert.deepEqual(treeBytes(path.join(root, ".mem")), before);
  });

  it("prints minimal and guided prompt profiles", (t) => {
    const root = makeTempDir(t);
    runOk(["init"], { cwd: root });
    const minimal = runOk(["prompt"], { cwd: root }).stdout;
    const guided = runOk(["prompt", "--profile", "guided"], { cwd: root }).stdout;
    assert.ok(!minimal.includes("hypotheses"));
    assert.ok(guided.includes("hypotheses"));
    assert.ok(guided.includes("verified") && guided.includes("unverified"));
    const payload = runJson<{ profile: string; prompt: string }>(["prompt"], root);
    assert.equal(payload.profile, "minimal");
    assert.equal(payload.prompt, minimal.trimEnd());
  });

  it("runs status without eager demo/web/mcp modules and supports help output", (t) => {
    const root = makeTempDir(t);
    const isolatedDist = path.join(root, "isolated-dist");
    fs.mkdirSync(path.join(isolatedDist, "llm"), { recursive: true });
    for (const entry of fs.readdirSync(path.join(REPO_ROOT, "dist"))) {
      if (!entry.endsWith(".js") || ["cli.js", "demo.js", "web.js", "mcp.js"].includes(entry)) {
        continue;
      }
      fs.copyFileSync(path.join(REPO_ROOT, "dist", entry), path.join(isolatedDist, entry));
    }
    for (const entry of fs.readdirSync(path.join(REPO_ROOT, "dist", "llm"))) {
      if (entry.endsWith(".js")) {
        fs.copyFileSync(path.join(REPO_ROOT, "dist", "llm", entry), path.join(isolatedDist, "llm", entry));
      }
    }
    fs.copyFileSync(CLI_PATH, path.join(isolatedDist, "cli.js"));
    fs.writeFileSync(path.join(isolatedDist, "package.json"), '{"type":"module"}\n', "utf8");

    const storeRoot = path.join(root, "store");
    const status = spawnSync(
      process.execPath,
      [path.join(isolatedDist, "cli.js"), "--root", storeRoot, "status", "--json"],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(status.status, 0, status.stderr);
    assert.equal((JSON.parse(status.stdout) as { counts: { notes: number } }).counts.notes, 0);

    const noArgs = runMem([], { cwd: root });
    assert.equal(noArgs.status, 2);
    assert.match(noArgs.stderr, /usage: mem/);

    const help = runMem(["--help"], { cwd: root });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /usage: mem/);
    assert.equal(help.stderr, "");

    const noteHelp = runMem(["note", "add", "--help"], { cwd: root });
    assert.equal(noteHelp.status, 0);
    assert.match(noteHelp.stdout, /usage: mem note add/);
  });

  it("serves the dashboard on an ephemeral port via mem serve and exits 0 on SIGINT", async (t) => {
    const root = makeTempDir(t);
    runOk(["init"], { cwd: root });

    const proc: ChildProcess = spawn(process.execPath, [CLI_PATH, "--root", root, "serve", "--port", "0"], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    proc.stderr?.setEncoding("utf8");
    proc.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });

    try {
      const port = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting for serve URL; stderr=${stderr}`)), 15_000);
        proc.stdout?.setEncoding("utf8");
        proc.stdout?.on("data", (chunk: string) => {
          stdout += chunk;
          const match = /http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout);
          if (match !== null) {
            clearTimeout(timer);
            resolve(Number(match[1]));
          }
        });
        proc.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`serve exited early (${code}): ${stderr}`));
        });
      });

      const overviewRes = await fetch(`http://127.0.0.1:${port}/api/overview`);
      const overview = (await overviewRes.json()) as { counts: { notes: number } };
      assert.equal(overviewRes.status, 200);
      assert.equal(overviewRes.headers.get("x-content-type-options"), "nosniff");
      assert.match(overviewRes.headers.get("content-security-policy") ?? "", /script-src 'sha256-/);
      assert.equal(overview.counts.notes, 0);

      const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
      assert.equal(htmlRes.status, 200);
      assert.match(await htmlRes.text(), /<title>Mem — Agent Memory Observatory<\/title>/);

      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("serve did not exit after SIGINT")), 10_000);
        proc.once("exit", (code) => {
          clearTimeout(timer);
          resolve(code);
        });
        proc.kill("SIGINT");
      });
      assert.equal(exitCode, 0, stderr);
      assert.match(stdout, /Stopped Mem dashboard\./);
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill("SIGKILL");
      }
    }
  });
});
