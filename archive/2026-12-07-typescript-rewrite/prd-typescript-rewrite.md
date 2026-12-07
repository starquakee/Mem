# PRD: Mem TypeScript Rewrite (`agent-mem` for Node.js & MCP)

## Introduction

Mem is a local-first four-layer agent memory system (Transcripts → Memory Notes → Wiki → bounded `MEMORY.md`) with online capture and offline Dreaming. The existing implementation is Python (`>=3.11`, stdlib-only). Most agent harnesses (Vercel AI SDK, LangGraph.js, Mastra, MCP clients, VS Code extensions) are TypeScript/Node, and coding-agent users already have Node installed.

This run rewrites Mem in **TypeScript for Node.js `>=22`** (ESM, **zero runtime dependencies**), keeping the `.mem/` v1 on-disk format **100% compatible** with the Python version, moving the Python implementation to `python/` as a reference for cross-language tests, and adding a built-in **stdio MCP server (`mem mcp`)**.

## References

- Authoritative architecture & invariants: `tasks/prd-agent-memory.md` (original PRD; unchanged semantics unless noted here)
- Existing Python reference implementation (moved to `python/` in US-101): `python/src/mem/*.py`, `python/tests/`
- Anthropic Research: https://www.anthropic.com/research/components-of-agent-memory
- Ralph contract: `prd.json`, `progress.txt`, `scripts/ralph/AGENTS.md`

## Decisions

- **Runtime & packaging:** Node.js `>=22`, ESM (`"type": "module"`), package name `agent-mem`, version `0.2.0`, binary `mem` → `./dist/cli.js`. `dependencies: {}` (ZERO runtime third-party dependencies; only `node:*` built-ins and global `fetch`/`AbortController`/`Buffer`/`URL`). Dev dependencies: `typescript` (`^7.0.2`) and `@types/node` (`^26.6.11`) ONLY.
- **TypeScript config:** `tsconfig.json` (`"module": "NodeNext"`, `"moduleResolution": "NodeNext"`, `"target": "ES2023"`, `"strict": true`, `"rootDir": "src"`, `"outDir": "dist"`, `"declaration": true`, `"sourceMap": true`). Relative ESM imports in TS must include `.js` extensions (e.g. `import { MemStore } from "./store.js"`).
- **Test config & runner:** `tsconfig.test.json` extends `tsconfig.json` with `"rootDir": "."`, `"outDir": ".test-build"`, `"noEmit": false`, including `src/**/*.ts` and `test/**/*.ts`. Tests use `node:test` (`describe`/`it` or `test`) + `node:assert/strict`.
  - `npm run typecheck` = `tsc --noEmit -p tsconfig.test.json`
  - `npm run build` = `tsc -p tsconfig.json`
  - `npm run build:test` = `tsc -p tsconfig.test.json`
  - `npm run test:unit` = `npm run build:test && node --test .test-build/test/unit/`
  - `npm test` = `npm run build:test && node --test .test-build/test/`
- **Repo layout migration (US-101):** Move `pyproject.toml`, `uv.lock`, `.python-version`, `src/` (Python package), and `tests/` (Python tests) into `python/`. Root `src/` becomes TypeScript; root `test/` holds TS tests (`test/unit/`, `test/e2e/`). Keep `web/index.html` at root `web/` and include `"web"` in `package.json` `"files"` (`["dist", "web"]`).
- **Cross-language `.mem/` v1 compatibility (MANDATORY):**
  - Identical directory layout: `manifest.json` (`{"schema_version": 1, "created_at": ISO8601}`), `config.json`, `MEMORY.md`, `transcripts/<session>.jsonl`, `notes/<id>.md`, `wiki/index.md` + `wiki/<slug>.md`, `runs/<run_id>.json`, `snapshots/<run_id>/`.
  - `nowIso()`: UTC ISO8601 with `Z` and microsecond-style precision (`new Date().toISOString()` has milliseconds `...123Z`, which Python parses fine; optional `process.hrtime` microseconds allowed). Must always end in `Z`.
  - `estimateTokens(text)`: match by Unicode code point `/[\u4e00-\u9fff]|[A-Za-z0-9_]+|[^\s]/gu` (use `Array.from(text.matchAll(...))` so surrogate pairs like emoji count as 1, NOT 2). CJK or non-ASCII single char = 1; ASCII word run length `n` = `Math.ceil(n / 4)`.
  - `canonicalJson(value)`: recursively sort object keys (`Object.keys().sort()`), emit compact JSON with no spaces, UTF-8 (never ASCII-escape Unicode). Must match Python `json.dumps(..., sort_keys=True, separators=(",", ":"), ensure_ascii=False)` for strings, integers, booleans, null, arrays, and plain objects. Reject `undefined`, functions, symbols, non-finite numbers, and non-integer numbers in transcript metadata hashing (or normalize clearly; golden fixtures use strings/ints/bools).
  - Transcript hash: SHA-256 hex of `canonicalJson({id, session_id, seq, timestamp, role, kind, content, metadata, prev_hash})`.
  - Frontmatter: identical `---` format (`key: scalar` or `key: [a, "b c"]`), JSON double-quoting with `ensure_ascii=False` semantics when quoting is required.
  - File reads/writes: preserve raw bytes/CRLF (`fs.readFileSync(path, "utf8")` in Node does NOT translate `\r\n`, which matches Python `newline=""`). Atomic writes write a sibling temp file, `fsync`, then `fs.renameSync`.
- **Concurrency without `flock`:** Node stdlib lacks `fcntl.flock`. Implement `withFileLock(lockPath, fn, options?)` in `src/store.ts` using `fs.openSync(lockPath, "wx")` (atomic exclusive create) containing JSON `{pid, created_at}`. If `EEXIST`, check if holder PID is alive (`process.kill(pid, 0)`) and lock age; reclaim only if process is dead or lock is older than `staleMs` (default 30_000); otherwise retry with short backoff up to `timeoutMs` (default 10_000), then throw `LockError`. Always release in `finally`.
- **Dreaming & LLM providers:** Port the exact 3-stage pipeline (`audit` → `consolidate` → `curate`) and all safety guards from `python/src/mem/dream*.py`. `OpenAICompatibleDreamer` uses global `fetch` with `AbortSignal.timeout()`. `CLIDreamer` uses `node:child_process.spawnSync` (no shell, `stdio: ["ignore", "pipe", "pipe"]`, flags before `-p`).
- **MCP server (`mem mcp`):** Newline-delimited JSON-RPC 2.0 over stdio (MCP stdio transport). Handle `initialize` (negotiate protocol `2024-11-05`, return `capabilities: {tools: {}}` and `serverInfo: {name: "agent-mem", version}`), `notifications/initialized` (no reply), `ping` (`{}`), `tools/list`, `tools/call`. Tools: `mem_context`, `mem_search`, `mem_log`, `mem_note_add`, `mem_note_list`, `mem_dream`, `mem_rollback`, `mem_status`. Results use `{content: [{type: "text", text: JSON.stringify(...)}], isError?: boolean}`. stdout carries ONLY JSON-RPC frames; all diagnostics go to stderr.
- **Dashboard (`mem serve`):** `node:http` server serving the 5 read-only JSON endpoints (`/api/overview`, `/api/transcripts`, `/api/notes`, `/api/wiki`, `/api/runs`) with identical JSON shapes to `python/src/mem/web.py`, plus `/` serving `web/index.html` resolved via `import.meta.url` (`../../web/index.html` from `dist/web.js`). Preserve SHA-256 hash-based CSP and security headers. Non-GET → 405, unknown → 404.
- **Commit convention:** `"{type}: {title} ({id})"`, English, no AI co-author trailers.

## Goals

- Provide a typed ESM TypeScript package (`agent-mem`) installable via npm/npx with zero runtime dependencies.
- Achieve full feature parity with the Python engine, CLI, demos, and web dashboard.
- Add a working `mem mcp` stdio server for Kimi Code, Codex, and Claude Code.
- Guarantee bidirectional `.mem/` v1 compatibility between `python/` and `src/` (TS).

## Non-Goals

- No external runtime npm dependencies (no `yaml`, `zod`, `@modelcontextprotocol/sdk`, `express`, `commander`).
- No deletion of the Python implementation or its history (`python/` stays for reference and compat tests).
- No `npm publish` during this run (local/global linking only until user approves publishing).
- No changes to `web/index.html` UI design (reuse the existing dashboard HTML as-is).
- No silent truncation of `MEMORY.md`, no weakening of existing validation guards.

## User Stories

### US-101: Repo layout migration, TS toolchain, and core types/helpers
**Description:** As a TypeScript harness author, I want the repo set up as a strict ESM TypeScript package with core types and cross-language helpers so that subsequent stories share one toolchain and wire format.
**Owned Paths:** `package.json`, `package-lock.json`, `tsconfig.json`, `tsconfig.test.json`, `.gitignore`, `python/**`, `src/**`, `test/unit/models.test.ts`
**Depends On:** `[]`
**Validation Commands:**
- `npm run typecheck`
- `npm run build:test && node --test .test-build/test/unit/models.test.js`

**Acceptance Criteria:**
- [ ] Move `pyproject.toml`, `uv.lock`, `.python-version`, `src/` (Python), and `tests/` (Python) into `python/` using `git mv` semantics (all Python files preserved under `python/`).
- [ ] Create root `package.json` (`agent-mem`, `0.2.0`, `"type": "module"`, `engines.node >=22`, `bin.mem = "./dist/cli.js"`, `files = ["dist", "web"]`, `dependencies = {}`, devDeps `typescript` + `@types/node`, scripts `typecheck`/`build`/`build:test`/`test:unit`/`test`) and run `npm install`.
- [ ] Update `.gitignore` to include `node_modules/`, `.test-build/`, `*.tsbuildinfo` (keeping `dist/`, `.mem/`, `.venv/`).
- [ ] Implement `src/config.ts` (`MemConfig`, `DEFAULT_CONFIG`, validation matching Python) and `src/models.ts` (interfaces + validators/parsers for `TranscriptEvent`, `MemoryNote`, `WikiPage`, `SearchResult`, `DreamRun`, `ROLES`, `EVENT_KINDS`, `NOTE_STATUSES`, `SLUG_RE`, `NOTE_ID_RE`, `GENESIS_HASH`, `nowIso()`, `estimateTokens()`, `canonicalJson()`, `sha256Hex()`, `computeEventHash()`, `verifyEventHash()`).
- [ ] Unit tests in `test/unit/models.test.ts` verify config/model validation, emoji/CJK/English token counts (emoji = 1 token), and exact SHA-256 parity against a Python-generated `TranscriptEvent` fixture.
- [ ] `npm run typecheck` and focused tests pass.

### US-102: Store layout, atomic IO, snapshots, and cross-platform lockfile
**Description:** As a user, I want crash-safe `.mem/` storage with snapshots and cross-platform file locking so that concurrent agents and failed dreams never corrupt state.
**Owned Paths:** `src/store.ts`, `test/unit/store.test.ts`
**Depends On:** `["US-101"]`
**Validation Commands:**
- `npm run typecheck`
- `npm run build:test && node --test .test-build/test/unit/store.test.js`

**Acceptance Criteria:**
- [ ] `MemStore` (`new MemStore(root: string, memDir = ".mem")`) exposes paths (`manifestPath`, `configPath`, `memoryPath`, `transcriptsDir`, `notesDir`, `wikiDir`, `runsDir`, `snapshotsDir`), `init()` (idempotent, writes `manifest.json` `schema_version: 1`, `config.json`, `# Memory Index\n` `MEMORY.md`, creates subdirs, throws `SchemaVersionError` on unsupported schema), `readConfig()`, `writeConfig()`.
- [ ] `atomicWriteText(path, text)` writes UTF-8 to a sibling temp file, `fsync`s, and `renameSync`s; cleans up temp file on error.
- [ ] `createSnapshot(runId)` / `restoreSnapshot(runId)` back up and restore `MEMORY.md`, `notes/`, `wiki/` exactly (removing post-snapshot files; `SnapshotNotFoundError` when absent).
- [ ] `withFileLock(lockPath, fn, {timeoutMs?, staleMs?}?)` uses `openSync(..., "wx")`, rejects concurrent holders with retry/timeout (`LockError`), reclaims dead-PID or stale locks, and always unlinks in `finally`.
- [ ] Unit tests cover init idempotency, schema mismatch, atomic write, snapshot round-trip with file deletion, and lock mutual exclusion + stale-lock reclaim across child processes/threads.
- [ ] `npm run typecheck` and focused tests pass.

### US-103: Layer 1 — Append-only Transcript log with SHA-256 chain
**Description:** As an agent, I want tamper-evident JSONL transcripts compatible with Python so that Dreaming has ground truth to audit against.
**Owned Paths:** `src/transcripts.ts`, `test/unit/transcripts.test.ts`
**Depends On:** `["US-102"]`
**Validation Commands:**
- `npm run typecheck`
- `npm run build:test && node --test .test-build/test/unit/transcripts.test.js`

**Acceptance Criteria:**
- [ ] `TranscriptStore` (`append(sessionId, role, kind, content, metadata?)`, `listSessions()`, `readSession(sessionId)`, `getEvent(ref)`, `verifyChain(sessionId)`, `stats()`) matches Python behavior and event schema (`evt_000001`, 1-based `seq`, `GENESIS_HASH` genesis, canonical SHA-256 chain).
- [ ] Rejects invalid `sessionId` (traversal/separators), invalid `role`/`kind`, non-string `content`, symlinks, interior blank lines, and appending to a non-empty file missing a trailing `\n` (without modifying the file).
- [ ] Splits strictly on `"\n"` (preserves `\u2028` / `\u2029` inside JSON strings) and serializes concurrent appends via `withFileLock` on a session lockfile.
- [ ] Unit tests cover multi-session append, hash-link verification, tamper/truncation/unterminated-tail detection, `getEvent` (`ValueError`-equivalent for bad ref, missing-event error), stats, and multi-process concurrent appends.
- [ ] `npm run typecheck` and focused tests pass.

### US-104: Layer 2 — Strict frontmatter and Memory Notes lifecycle
**Description:** As an agent, I want Markdown notes with strict frontmatter and verification status so that salient lessons carry provenance across Python and TypeScript.
**Owned Paths:** `src/frontmatter.ts`, `src/notes.ts`, `test/unit/notes.test.ts`
**Depends On:** `["US-102"]`
**Validation Commands:**
- `npm run typecheck`
- `npm run build:test && node --test .test-build/test/unit/notes.test.js`

**Acceptance Criteria:**
- [ ] `src/frontmatter.ts` implements `parseFrontmatter(text)`, `parseFrontmatterBlock(block)`, `dumpFrontmatter(metadata)`, and `serializeFrontmatter(metadata, body)` matching Python's scalar/inline-list rules and error cases.
- [ ] `NoteStore` implements `create({body, sessionId, sourceEvents?, tags?, status?, noteId?})`, `get(noteId)`, `list(status?)`, `update(noteId, patch)` (`body`, `status`, `tags`, `sourceEvents`, `incrementUse`), and `delete(noteId)`.
- [ ] Auto IDs match `^note-\d{8}-[0-9a-f]{6}$`; `updatedAt` refreshes; preserves CRLF/CR in bodies byte-for-byte; rejects path traversal, symlinks, invalid status, and blank bodies.
- [ ] Unit tests cover frontmatter round-trip (Chinese, quotes, escapes, lists), malformed frontmatter, lifecycle transitions, `useCount`, CRLF preservation, and Python fixture parity.
- [ ] `npm run typecheck` and focused tests pass.

### US-105: Layer 4 — Injected Context loader and hard budget guard
**Description:** As an agent harness, I want a bounded `MEMORY.md` loader so that every session starts within the 200-line / 25 KB budget without silent truncation.
**Owned Paths:** `src/context.ts`, `test/unit/context.test.ts`
**Depends On:** `["US-102"]`
**Validation Commands:**
- `npm run typecheck`
- `npm run build:test && node --test .test-build/test/unit/context.test.js`

**Acceptance Criteria:**
- [ ] `ContextManager` exposes `measure(text): BudgetUsage` (`lines`, `bytes`, `estimatedTokens`, `withinLines`, `withinBytes`, `withinBudget`), `validate(text)` (throws `BudgetExceededError` carrying `usage`), `load(strict = true)`, and `write(text)` (validates before atomic write).
- [ ] Line counting splits strictly on `\n` (`""` = 0, `"a\n"` = 1); byte counting uses `Buffer.byteLength(text, "utf8")`.
- [ ] `extractLinks(text)` and `WIKI_LINK_RE` parse `[[slug]]` / `[[slug|Label]]`; `brokenLinks(text?)` validates slugs and checks existing `wiki/<slug>.md` files.
- [ ] Unit tests cover 200/201 lines, 25600/25601 multibyte UTF-8 bytes, atomic rejection on over-budget write, CRLF verbatim load, and link extraction/broken-link detection.
- [ ] `npm run typecheck` and focused tests pass.

### US-106: Layer 3 — Wiki representations, link graph, and Borges bloat guard
**Description:** As an agent, I want linked Wiki pages with provenance and bloat detection so that notes become a navigable knowledge map.
**Owned Paths:** `src/wiki.ts`, `test/unit/wiki.test.ts`
**Depends On:** `["US-104", "US-105"]`
**Validation Commands:**
- `npm run typecheck`
- `npm run build:test && node --test .test-build/test/unit/wiki.test.js`

**Acceptance Criteria:**
- [ ] `WikiStore` provides `upsert({slug, title, body, sourceNotes?, sourceEvents?})`, `get(slug)`, `list()` (sorted by slug, rejecting reserved `index`), `delete(slug)`, and `rebuildIndex()` (auto-called on mutations).
- [ ] `graph()` returns `{nodes, edges}`; `danglingLinks()` reports missing targets; `repairLinks(mapping)` performs single-hop label-preserving rewrites across Wiki pages and `MEMORY.md`, pre-validating `MEMORY.md` budget before any write.
- [ ] `bloatCheck()` returns `{wikiChars, sourceChars, ratio, borgesWarning}` (`sourceChars >= 1000 && ratio > config.borgesRatioWarn`).
- [ ] Unit tests cover CRUD + index sync, graph/dangling detection, label-preserving repair, over-budget atomic rejection, invalid slugs, and Borges threshold boundaries.
- [ ] `npm run typecheck` and focused tests pass.

### US-107: Hybrid retrieval — BM25 search with Wiki graph expansion
**Description:** As an agent, I want fast local BM25 search with Wiki link expansion and token-budgeted snippets so that retrieval stays relevant and compact.
**Owned Paths:** `src/search.ts`, `test/unit/search.test.ts`
**Depends On:** `["US-103", "US-104", "US-106"]`
**Validation Commands:**
- `npm run typecheck`
- `npm run build:test && node --test .test-build/test/unit/search.test.js`

**Acceptance Criteria:**
- [ ] `SearchEngine.query(text, {limit = 10, includeTranscripts = false, expandWiki = true, maxTokens = 2000}?)` implements BM25 (`k1=1.5`, `b=0.75`, non-negative Lucene IDF) over `note:<id>`, `wiki:<slug>`, and optional `transcript:<session>:<event_id>`.
- [ ] Tokenizer handles case-insensitive ASCII words and single CJK characters; 1-hop Wiki expansion applies `0.5x` decay with cycle-safe dedup; sorts by `(-score, docId)`.
- [ ] Snippet packing never exceeds `maxTokens` (measured with `estimateTokens`), truncating around matches with `…`; empty/zero-score queries return `[]`.
- [ ] Unit tests cover BM25 reference scores, Chinese matching, Wiki expansion without duplicates, transcript opt-in, empty queries, and strict token budgets.
- [ ] `npm run typecheck` and focused tests pass.

### US-108: Online capture helpers and minimal vs guided prompt profiles
**Description:** As an agent developer, I want session-start bundles and capture helpers so that online note-taking follows Anthropic's salience guidance.
**Owned Paths:** `src/prompts.ts`, `src/capture.ts`, `test/unit/capture.test.ts`
**Depends On:** `["US-103", "US-104", "US-105", "US-107"]`
**Validation Commands:**
- `npm run typecheck`
- `npm run build:test && node --test .test-build/test/unit/capture.test.js`

**Acceptance Criteria:**
- [ ] `getPromptProfile(profile)` returns `MINIMAL_PROMPT` and `GUIDED_PROMPT` matching Python guidance (neither restricts to failures only).
- [ ] `SessionCapture.sessionStart(profile?)` returns `{memoryMd, prompt, budget, warnings}` (over-budget `MEMORY.md` returns `memoryMd: ""` + warning without crashing).
- [ ] `recordEvent`, `recordNote`, and `recordFeedback` (pre-validates all `noteIds` before appending the feedback event and marking notes `verified`/`stale` with provenance) match Python semantics.
- [ ] Unit tests cover profile differences, within/over-budget session start, and feedback-driven status transitions with no partial writes on invalid input.
- [ ] `npm run typecheck` and focused tests pass.

### US-109: Pluggable LLM Dreamer providers (Scripted, fetch OpenAI-compatible, CLI)
**Description:** As a user, I want interchangeable Dreamer backends so that offline demos are deterministic while real Dreaming can call an LLM API or local CLI.
**Owned Paths:** `src/llm/base.ts`, `src/llm/scripted.ts`, `src/llm/openai.ts`, `src/llm/cli.ts`, `src/llm/index.ts`, `test/unit/llm.test.ts`
**Depends On:** `["US-101"]`
**Validation Commands:**
- `npm run typecheck`
- `npm run build:test && node --test .test-build/test/unit/llm.test.js`

**Acceptance Criteria:**
- [ ] `base.ts` defines `Dreamer` (`completeJson(stage, payload): Promise<Record<string, unknown>>`), `DreamerError`, `extractJson(text)` (raw, fenced, prose-wrapped objects; rejects arrays/scalars), and `buildStagePrompt(stage, payload)`.
- [ ] `scripted.ts` implements `ScriptedDreamer` with exact stage defaults, custom-handler precedence, `hasCustomHandler(stage)`, and `registerDefaultHandler(stage, fn)`.
- [ ] `openai.ts` implements `OpenAICompatibleDreamer` using global `fetch` + `AbortSignal.timeout` against `{baseUrl}/chat/completions` (`OPENAI_API_KEY`, `MEM_LLM_MODEL`, `OPENAI_BASE_URL`), raising `DreamerError` on missing config, HTTP error, or timeout without leaking keys.
- [ ] `cli.ts` implements `CLIDreamer` (`spawnSync` without shell, flags before `-p`, timeout, stderr capture) and `createDreamer(provider, options)` for `"scripted" | "openai" | "kimi" | "claude"`.
- [ ] Unit tests mock `fetch` and `child_process.spawnSync` (100% offline) covering success, errors, timeouts, and JSON extraction edge cases.
- [ ] `npm run typecheck` and focused tests pass.

### US-110: Dreaming Stage 1 — Transcript audit and contradiction repair
**Description:** As an agent, I want offline auditing against raw transcripts so that wrong in-session notes are corrected before future sessions trust them.
**Owned Paths:** `src/dream-audit.ts`, `test/unit/dream-audit.test.ts`
**Depends On:** `["US-103", "US-104", "US-109"]`
**Validation Commands:**
- `npm run typecheck`
- `npm run build:test && node --test .test-build/test/unit/dream-audit.test.js`

**Acceptance Criteria:**
- [ ] `auditNotes(store, dreamer)` sends active notes + resolved events + session events to `dreamer.completeJson("audit", payload)`.
- [ ] Validates ALL proposed corrections (`note_id`, `new_body`, `new_status`, `reason`, resolvable `evidence_event`, no duplicate/inactive targets) before any write; throws `AuditValidationError` with structured `errors` on failure.
- [ ] Registers deterministic `ScriptedDreamer` audit rules (`metadata.correction` and `Correction: <old> -> <new>`, checking cited + later same-session events) via `registerDefaultHandler`.
- [ ] Unit tests cover LLM corrections, all-or-nothing invalid batch rejection, Mt. Moon east→west deterministic correction, and no-op repeat pass.
- [ ] `npm run typecheck` and focused tests pass.

### US-111: Dreaming Stages 2 & 3 — Wiki consolidation and bounded promotion/demotion
**Description:** As an agent, I want Dreaming to weave notes into a linked Wiki and curate `MEMORY.md` by value within its hard budget.
**Owned Paths:** `src/dream-consolidate.ts`, `src/dream-curate.ts`, `test/unit/dream-consolidate.test.ts`, `test/unit/dream-curate.test.ts`
**Depends On:** `["US-105", "US-106", "US-109"]`
**Validation Commands:**
- `npm run typecheck`
- `npm run build:test && node --test .test-build/test/unit/dream-consolidate.test.js .test-build/test/unit/dream-curate.test.js`

**Acceptance Criteria:**
- [ ] `consolidateWiki(store, dreamer)` validates proposed pages, pre-validates `MEMORY.md` link repairs before any `upsert`, archives notes only when represented in a citing page, and registers deterministic tag-grouped Wiki consolidation.
- [ ] `curateContext(store, dreamer)` scores candidates (`verified`, `useCount`, citations, recency), sorts Wiki pointers by `(-score, slug)` using ALL notes (including archived), validates proposed Wiki page links and `MEMORY.md` budget/links before writing, and demotes overflow details to Wiki pages.
- [ ] Unit tests cover consolidation + archival, descending Wiki pointer retention under tight budget, atomic over-budget repair rejection, dangling-link rejection in proposed pages, and 360-note budget safety (≤200 lines / ≤25,600 bytes).
- [ ] `npm run typecheck` and focused tests pass.

### US-112: Atomic Dream orchestrator and E2E benchmark demos
**Description:** As a user, I want an atomic `runDream` pipeline with rollback and reproducible demo scenarios proving cross-session learning and error correction.
**Owned Paths:** `src/dream.ts`, `src/demo.ts`, `test/unit/dream.test.ts`, `test/e2e/demo.test.ts`
**Depends On:** `["US-108", "US-110", "US-111"]`
**Validation Commands:**
- `npm run typecheck`
- `npm run build:test && node --test .test-build/test/unit/dream.test.js .test-build/test/e2e/demo.test.js`

**Acceptance Criteria:**
- [ ] `runDream(store, dreamer)` acquires `.mem/.dream.lock` via `withFileLock`, snapshots to `snapshots/<run_id>/`, runs `audit` → `consolidate` → `curate` on an isolated staging store, and atomically swaps `MEMORY.md`/`notes/`/`wiki/` + writes `runs/<run_id>.json`; any failure leaves live `.mem/` untouched.
- [ ] `rollbackDream(store, runId)` restores the snapshot (rejecting double rollback) and updates the run report; `listDreamRuns(store)` returns chronological reports.
- [ ] `runMtMoonDemo(root)`, `runContinualLearningDemo(root, questions = 40)`, and `runDemo(root, scenario = "all")` reproduce Mt. Moon correction and continual learning (25% → 85% → 100%, 327 notes, `MEMORY.md` ≤200 lines / ≤25,600 bytes, ~34 lines / ~3.4 KB).
- [ ] Unit + E2E tests verify stage-failure atomicity, rollback exactness, lock contention, and both demo post-conditions.
- [ ] `npm run typecheck` and focused tests pass.

### US-113: Full `mem` CLI and packaged read-only Web Dashboard
**Description:** As a user, I want a complete `mem` CLI and `mem serve` dashboard bundled in the npm package so that I can operate and inspect memory from any terminal.
**Owned Paths:** `src/cli.ts`, `src/web.ts`, `test/unit/web.test.ts`, `test/e2e/cli.test.ts`
**Depends On:** `["US-112"]`
**Validation Commands:**
- `npm run typecheck`
- `npm run build:test && node --test .test-build/test/unit/web.test.js .test-build/test/e2e/cli.test.js`

**Acceptance Criteria:**
- [ ] `src/cli.ts` (`#!/usr/bin/env node`, `main(argv): Promise<number>`) implements `init`, `log`, `note add/list`, `context`, `search`, `dream`, `rollback`, `status`, `prompt`, `demo`, `serve`, and a `mcp` placeholder/dispatch (lazy `import("./mcp.js")` so US-114 can add `src/mcp.ts` without editing `cli.ts`), supporting `--root` and `--json` with clean stderr errors and non-zero exit codes.
- [ ] `src/web.ts` implements `createServer(store, {host = "127.0.0.1", port = 0})` and `serve(store, {host, port})` via `node:http`, serving root `web/index.html` via `import.meta.url` and `/api/overview|transcripts|notes|wiki|runs` with identical JSON shapes to Python, SHA-256 hash CSP + security headers, 405 on non-GET, 404 on unknown.
- [ ] Unit tests verify HTTP endpoints/headers/read-only behavior; E2E subprocess tests run `node dist/cli.js` through `init → log → note add → dream → demo → status → search → rollback`.
- [ ] `npm run typecheck` and focused tests pass.

### US-114: Stdio MCP Server (`mem mcp`), cross-language Python↔TS tests, and bilingual README
**Description:** As a Kimi Code / Codex / Claude Code user, I want a native MCP server and verified Python↔TS compatibility with clear npm/npx docs so that I can adopt the TS rewrite immediately.
**Owned Paths:** `src/mcp.ts`, `src/index.ts`, `test/e2e/mcp.test.ts`, `test/e2e/compat-python.test.ts`, `README.md`, `README.zh-CN.md`
**Depends On:** `["US-113"]`
**Validation Commands:**
- `npm run typecheck`
- `npm test`

**Acceptance Criteria:**
- [ ] `src/mcp.ts` implements the stdio JSON-RPC 2.0 MCP server (`initialize` protocol `2024-11-05`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`) exposing `mem_context`, `mem_search`, `mem_log`, `mem_note_add`, `mem_note_list`, `mem_dream`, `mem_rollback`, `mem_status`; stdout contains ONLY JSON-RPC lines.
- [ ] `src/index.ts` exports all public classes, functions, and types for TS harnesses.
- [ ] `test/e2e/mcp.test.ts` spawns `node dist/cli.js mcp` and verifies `initialize` → `tools/list` (8 tools) → `tools/call` (`mem_log`, `mem_note_add`, `mem_dream`, `mem_context`, `mem_search`) over stdio.
- [ ] `test/e2e/compat-python.test.ts` runs `uv run --project python python -c ...` to generate a Python `.mem/` store (with notes, transcripts, wiki), verifies TS reads/hashes/dreams it, then writes a TS store and verifies Python reads it and `verify_chain` passes.
- [ ] `README.md` and `README.zh-CN.md` stay concise in plain English/Chinese: npm/npx quickstart, MCP config snippets for Kimi Code (`mcp.json`), Codex, and Claude Code, keeping evaluation results and noting `python/` as the reference implementation.
- [ ] Verify in browser using desktop browser MCP (`mcp__desktop_browser__run`): start TS `mem serve` on the root `.mem/` demo store and confirm all five views render.
- [ ] `npm run typecheck` and `npm test` pass.

## Functional Requirements

- **FR-1:** Root package builds with `tsc` into ESM `dist/` with zero runtime npm dependencies.
- **FR-2:** All `.mem/` v1 files written by TS are readable by Python and vice versa, including SHA-256 transcript chains and frontmatter notes.
- **FR-3:** `MEMORY.md` enforces 200 lines / 25,600 UTF-8 bytes on every write and never silently truncates.
- **FR-4:** `mem dream` executes `audit` → `consolidate` → `curate` in an isolated staging store with pre-dream snapshot, lockfile exclusion, and `mem rollback`.
- **FR-5:** `mem demo --scenario all` reproduces Mt. Moon correction and continual-learning accuracy lift within budget.
- **FR-6:** `mem serve` serves the packaged `web/index.html` and read-only JSON API with hash-based CSP.
- **FR-7:** `mem mcp` speaks MCP over stdio (newline-delimited JSON-RPC 2.0) with 8 memory tools.

## Validation

- **Per-story gate (`scripts/ralph/validate.sh`):**
  ```bash
  npm run typecheck
  npm run test:unit
  ```
  Plus each story's focused `node --test` command.
- **Final aggregate gate (`scripts/ralph/final-validation.sh`):**
  ```bash
  npm run typecheck
  npm test
  DEMO_DIR="$(mktemp -d)"
  trap 'rm -rf "$DEMO_DIR"' EXIT
  node dist/cli.js --root "$DEMO_DIR" init
  node dist/cli.js --root "$DEMO_DIR" demo --scenario all
  node dist/cli.js --root "$DEMO_DIR" status --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);if(!j)process.exit(1)})'
  node scripts/mcp-smoke.mjs
  jq -e 'all(.userStories[]; .passes == true)' prd.json
  ```
  (MCP stdio smoke can also be invoked directly from `node --test .test-build/test/e2e/mcp.test.js` so no extra repo script is required.)
- **Browser verification:** TS `mem serve` verified in the desktop browser against a populated `.mem/` store.

## Risks

- **JSON number canonicalization (`1.0` vs `1`):** Mitigated by rejecting non-integer numbers in transcript hash metadata (or documenting integer/string metadata) and testing exact hash parity on shared fixtures.
- **Cross-platform locking without `flock`:** Mitigated by atomic `wx` lockfiles with PID liveness checks, stale timeouts, and multi-process contention tests.
- **MCP protocol framing bugs:** Mitigated by real stdio subprocess tests (`initialize`, `tools/list`, `tools/call`) and strict separation of stdout (JSON-RPC) vs stderr (logs).
- **Porting regressions:** Mitigated by module-by-module story order, independent review, and running `python/` + TS against the same `.mem/` directories.

## Success Metrics

- `npm run typecheck` and `npm test` (unit + E2E + MCP + Python↔TS compatibility) pass with `dependencies: {}`.
- `node dist/cli.js demo --scenario all` matches Python demo metrics (25% → 85% → 100%, `MEMORY.md` ≤ 200 lines / ≤ 25,600 bytes).
- Python-generated `.mem/` stores load, verify hashes, and dream cleanly in TS; TS-generated stores pass Python `verify_chain`.
- MCP stdio handshake and tool calls succeed from a real client subprocess.
- TS `mem serve` renders the populated dashboard in the browser.
