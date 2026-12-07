# PRD: Mem Production Hardening — Real LLM Dreaming, Full MCP Loop, Search Quality & OSS Polish

## Introduction

Mem's TypeScript rewrite (`agent-mem@0.2.0`) reached full feature parity with Python and passes 771 tests with `ScriptedDreamer`. Auditing the codebase for real-world daily use with Kimi Code, Codex, and Claude Code (and for npm/open-source distribution) identified six concrete gaps:

1. **Real LLM Dreaming risks:** `audit`/`curate` serialize full history (`all_notes` including hundreds of `stale` notes, full `session_events`) into LLM prompts; empty stages still invoke the LLM; single validation hiccups abort without retry; and `WikiStore.upsert()` rebuilds `wiki/index.md` on every write ($O(P^2)$).
2. **`CLIDreamer` argv overflow & tool-safety:** Passing huge prompts via `spawnSync(..., ["-p", prompt])` can hit OS `ARG_MAX` (`E2BIG`), and CLI agents run with write tools enabled by default.
3. **Search noise from archived `stale` notes:** `SearchEngine` indexes consolidated `stale` notes equally alongside their Wiki pages, causing duplicate hits that consume `limit` and `maxTokens`.
4. **Incomplete MCP workflow:** `MEMORY.md` points agents to `[[slug]]` Wiki pages, yet `mem mcp` lacks `mem_wiki_read`, `mem_wiki_list`, `mem_feedback`, MCP `resources/*`, and a CLI `--provider` flag for `mem mcp`.
5. **Dashboard polish:** `web/index.html` fetches `/api/notes` without displaying them, and carries minor `kill-ai-slop` visual defaults (`backdrop-filter: blur(8px)`, decorative radial gradients).
6. **Open-source / npm readiness:** Missing `LICENSE`, GitHub Actions CI, and `package.json` metadata (`description`, `license`, `repository`, `homepage`, `keywords`).

## References

- Current TypeScript codebase: `src/*.ts`, `src/llm/*.ts`, `web/index.html`, `package.json`
- Previous TS rewrite PRD: `tasks/prd-typescript-rewrite.md`
- Ralph contract (updated): `scripts/ralph/AGENTS.md`, `prd.json`, `progress.txt`

## Decisions

- **Zero runtime dependencies remains strict:** `package.json` `dependencies` MUST remain `{}`.
- **Backward compatibility for `.mem/` v1 and Python parity:** All on-disk formats remain unchanged (`schema_version = 1`). `ScriptedDreamer` keeps full deterministic behavior (`all_notes` still passed when `dreamer instanceof ScriptedDreamer`, or scoring remains identical); compact payloads target external LLM dreamers.
- **No weakening of existing tests:** Existing tests must stay green; update assertions ONLY where a story intentionally changes default behavior (e.g. `SearchEngine` excluding `stale` notes by default, `MCP_TOOLS.length` growing from 8 to 11).
- **Commit & push convention (updated Ralph skill):** One clean commit per story using `{type}: {title}` (NO story IDs like `(US-201)` in commit messages, NO AI co-author trailers), pushed immediately to `origin/ralph/production-hardening` after each story lands.

## Goals

- Make real LLM Dreaming (`--provider openai|kimi|claude`) token-efficient, resilient to 1 validation slip, and safe against `ARG_MAX` / unintended file writes.
- Speed up bulk Wiki consolidation by avoiding redundant $O(P^2)$ index rebuilds.
- Keep default search results crisp by excluding archived `stale` notes unless requested.
- Complete the MCP loop with Wiki reading/listing, feedback recording, MCP resources, and `mem mcp --provider`.
- Surface notes in the web dashboard and remove remaining visual slop defaults.
- Add MIT `LICENSE`, complete npm metadata, and GitHub Actions CI.

## Non-Goals

- No new runtime npm dependencies.
- No changes to the `.mem/` v1 file schema or SHA-256 hashing rules.
- No `npm publish` during this run.
- No deletion of `python/` reference implementation.

## User Stories

### US-201: Harden real LLM Dreaming (compact payloads, no-op short-circuit, 1-retry repair, batch Wiki index)
**Description:** As a user running `mem dream` with a real LLM, I want bounded payloads, skipped no-op stages, automatic 1-time validation retry, and fast batch Wiki writes so that Dreaming is fast, cheap, and reliable.
**Owned Paths:** `src/wiki.ts`, `src/dream-audit.ts`, `src/dream-consolidate.ts`, `src/dream-curate.ts`, `src/dream.ts`, `test/unit/wiki.test.ts`, `test/unit/dream-audit.test.ts`, `test/unit/dream-consolidate.test.ts`, `test/unit/dream-curate.test.ts`, `test/unit/dream.test.ts`
**Depends On:** `[]`
**Validation Commands:**
- `npm run build:test && node --test .test-build/test/unit/wiki.test.js .test-build/test/unit/dream-audit.test.js .test-build/test/unit/dream-consolidate.test.js .test-build/test/unit/dream-curate.test.js .test-build/test/unit/dream.test.js`

**Acceptance Criteria:**
- [ ] `WikiStore.upsert(options)` accepts optional `rebuildIndex?: boolean` (default `true` for backward compatibility). `consolidateWiki` and `curateContext` pass `rebuildIndex: false` inside multi-page loops and call `wiki.rebuildIndex()` once after all upserts complete (still before link repair / `MEMORY.md` write).
- [ ] Short-circuit no-op stages for external (non-`ScriptedDreamer`) dreamers: `auditNotes` skips calling `completeJson` and returns `AuditResult({ checked: 0, corrected: 0 })` when there are 0 active notes; `consolidateWiki` skips calling `completeJson` and returns an empty `ConsolidateResult` when there are 0 active notes and 0 dangling links.
- [ ] Compact external LLM payloads (when `!(dreamer instanceof ScriptedDreamer)`):
  - `auditNotes`: cap `session_events` per session to cited events plus a ±5 event context window (and at most 40 recent events per session) with each event content capped at 2,000 chars.
  - `curateContext`: omit `all_notes` (pre-computed scores are already on each candidate) and cap `candidates` to top 100 and `wiki_pages` summaries to top 100 (body snippet ≤500 chars) so hundreds of stale notes never blow up LLM token usage. `ScriptedDreamer` still receives full payloads so deterministic scoring/tests stay identical.
- [ ] `runDream` wraps each external LLM stage with 1 automatic validation-repair retry: if the first response raises a validation/budget/link error (`AuditValidationError`, `ConsolidateValidationError`, `BudgetExceededError`, or `DreamerError` from stage validation — NOT transport/auth/timeout errors), retry `completeJson` once with `previous_errors` added to the payload before aborting the run.
- [ ] Unit tests verify: batch `rebuildIndex: false` produces identical `wiki/index.md` with only 1 rebuild; no-op external LLM stages make 0 `completeJson` calls; external `curate`/`audit` payloads omit `all_notes` and bound event/candidate counts; 1-retry succeeds when attempt 2 fixes validation errors and still aborts cleanly when attempt 2 fails.
- [ ] Typecheck and focused tests pass.

### US-202: Harden `CLIDreamer` against `ARG_MAX` and unintended agent writes
**Description:** As a user running `mem dream --provider kimi|claude`, I want large payloads handled safely without `E2BIG` errors and CLI invocations constrained against mutating workspace files.
**Owned Paths:** `src/llm/cli.ts`, `test/unit/llm.test.ts`
**Depends On:** `[]`
**Validation Commands:**
- `npm run build:test && node --test .test-build/test/unit/llm.test.js`

**Acceptance Criteria:**
- [ ] Add `CLIDreamer` safe-prompt transport: when the rendered prompt byte length exceeds `maxArgBytes` (default `65536`, configurable via `CLIDreamerOptions`), write the prompt to a temporary file inside `os.tmpdir()` (cleaned up in `finally` regardless of outcome) and pass a short `-p` instruction pointing to that file (or pipe via `input` when `stdinMode: true` is configured), preventing OS `ARG_MAX` / `E2BIG` failures.
- [ ] For default provider presets in `createDreamer`:
  - `"claude"` defaults to `["claude", "--permission-mode", "plan", "--disallowedTools", "Edit,Write,NotebookEdit"]` (read-only/plan mode, flags BEFORE `-p`, unless user overrides `command`).
  - `"kimi"` defaults to `["kimi", "--agent", "explore"]` (read-only built-in agent, flag BEFORE `-p`, unless user overrides `command`).
- [ ] Add `CLIDreamer` support for explicit `command` override without injecting extra flags, and keep `shell: false`, `timeout`, `ENOENT`-before-timeout classification, and `extractJson` extraction intact.
- [ ] Unit tests (100% offline, mocked `spawnSync`) cover: default read-only flags for `"kimi"` and `"claude"` placed before `-p`, explicit `command` override preserved verbatim, oversized prompt (> `maxArgBytes`) using temp-file transport with guaranteed cleanup on both success and failure, and `stdinMode: true` piping prompt to `spawnSync` `input`.
- [ ] Typecheck and focused tests pass.

### US-203: Filter archived `stale` notes from default search results
**Description:** As an agent searching memory, I want `mem search` to exclude archived `stale` notes by default so Wiki pages and active notes aren't crowded out by already-consolidated duplicates.
**Owned Paths:** `src/search.ts`, `src/cli.ts`, `src/demo.ts`, `test/unit/search.test.ts`, `test/e2e/demo.test.ts`, `test/e2e/cli.test.ts`, `test/e2e/compat-python.test.ts`
**Depends On:** `["US-201"]`
**Validation Commands:**
- `npm run build:test && node --test .test-build/test/unit/search.test.js .test-build/test/e2e/demo.test.js .test-build/test/e2e/cli.test.js .test-build/test/e2e/compat-python.test.js`

**Acceptance Criteria:**
- [ ] `SearchEngine.query(text, options)` adds `includeStale?: boolean` (default `false`). When `false`, notes with `status === "stale"` are excluded from BM25 indexing and results; when `true`, all notes are indexed (preserving exact Python-reference behavior for parity checks). Validate `includeStale` is a boolean if provided.
- [ ] CLI `mem search` adds `--include-stale` boolean flag forwarding to `SearchEngine.query`.
- [ ] `demo.ts` Mt. Moon post-dream search now naturally resolves `wiki:mt-moon` as the top hit (instead of the archived `stale` note), and continual-learning search hits verified/active notes and Wiki pages cleanly.
- [ ] Unit & E2E tests verify: default search excludes `stale` notes (so a consolidated rule returns `wiki:<slug>` without duplicate `note:<id>`), `includeStale: true` includes them, CLI `--include-stale` works, and Python parity tests pass `includeStale: true` where comparing directly against Python's unfiltered `SearchEngine`.
- [ ] Typecheck and focused tests pass.

### US-204: Complete MCP loop (Wiki read/list, feedback, resources, and `mem mcp --provider`)
**Description:** As a Kimi Code / Codex / Claude Code user, I want the MCP server to let agents read full Wiki pages, list topics, record feedback, browse MCP resources, and configure the default Dreamer provider.
**Owned Paths:** `src/mcp.ts`, `src/cli.ts`, `test/e2e/mcp.test.ts`, `test/e2e/cli.test.ts`
**Depends On:** `["US-203"]`
**Validation Commands:**
- `npm run build:test && node --test .test-build/test/e2e/mcp.test.js .test-build/test/e2e/cli.test.js`

**Acceptance Criteria:**
- [ ] Add 3 MCP tools to `src/mcp.ts` (total 11 tools):
  - `mem_wiki_read`: `{ slug: string }` → returns full `WikiPage` (`slug`, `title`, `body`, `source_notes`, `source_events`, `updated_at`) plus outbound `links` array; missing/invalid slug returns `isError: true`.
  - `mem_wiki_list`: `{}` → returns `{ pages: [{ slug, title, summary, link_count, source_notes_count, updated_at }], dangling_links, bloat_check }`.
  - `mem_feedback`: `{ session_id: string, content: string, correct: boolean, note_ids?: string[] }` → delegates to `SessionCapture.recordFeedback` and returns the logged event + updated note IDs/status.
- [ ] Add `include_stale?: boolean` (default `false`) to `mem_search` tool schema and handler.
- [ ] Implement MCP Resources (`capabilities: { tools: {}, resources: {} }`):
  - `resources/list` returns `mem://memory` (`MEMORY.md`, `text/markdown`) plus one `mem://wiki/<slug>` entry per existing Wiki page.
  - `resources/read` (`{ uri }`) returns `{ contents: [{ uri, mimeType: "text/markdown", text }] }` for `mem://memory` and `mem://wiki/<slug>`, or JSON-RPC `-32602` / `-32002` error for unknown URIs.
- [ ] Add `--provider <scripted|openai|kimi|claude>` to CLI `mem mcp` subcommand in `src/cli.ts`, forwarding `{ provider }` to `runMcpServer(store, { provider })`.
- [ ] `test/e2e/mcp.test.ts` exercises all 11 tools, `resources/list` + `resources/read`, `mem_search` `include_stale`, and `node dist/cli.js mcp --provider scripted` over stdio.
- [ ] Typecheck and focused tests pass.

### US-205: Dashboard Notes browser panel and visual slop cleanup
**Description:** As a user inspecting `.mem/` in `mem serve`, I want to browse and filter Memory Notes (already fetched from `/api/notes`) with a clean, slop-free UI.
**Owned Paths:** `web/index.html`, `test/unit/web.test.ts`
**Depends On:** `[]`
**Validation Commands:**
- `npm run build:test && node --test .test-build/test/unit/web.test.js`

**Acceptance Criteria:**
- [ ] Add a `Notes` section (`id="notes"`) and top-nav link in `web/index.html` rendering `state.notes` (already fetched from `/api/notes`) with status filter tabs (`All`, `Verified`, `Unverified`, `Stale`), showing note ID, status pill, tags, use count, full Markdown body, and clickable transcript provenance chips that jump to `#transcripts`. Keep all font sizes `>= 13px`, zero `innerHTML`, and strict hash-based CSP.
- [ ] Clean up decorative slop flagged by `kill-ai-slop`: remove `backdrop-filter: blur(8px)` on `.topnav` (use solid opaque paper surface), remove decorative background `radial-gradient` dot pattern on `body` and radial glow on `.graph-wrap` (use flat surface + hairline border).
- [ ] `test/unit/web.test.ts` verifies `id="notes"` is present, no `innerHTML`, strict SHA-256 CSP holds, and `node --check` passes on the extracted `<script>`.
- [ ] Verify in desktop browser (`mcp__desktop_browser__run`) on a populated demo store that the new Notes panel, filters, and provenance jumps render and work cleanly.
- [ ] Typecheck and focused tests pass.

### US-206: Open-source packaging metadata, MIT LICENSE, GitHub Actions CI, and README sync
**Description:** As a maintainer publishing `agent-mem` on GitHub/npm, I want a LICENSE, complete npm metadata, automated CI, and up-to-date bilingual docs.
**Owned Paths:** `package.json`, `LICENSE`, `.github/workflows/ci.yml`, `README.md`, `README.zh-CN.md`
**Depends On:** `["US-201", "US-202", "US-203", "US-204", "US-205"]`
**Validation Commands:**
- `npm test`
- `npm run build`

**Acceptance Criteria:**
- [ ] Add MIT `LICENSE` file (copyright 2026 STAR-QUAKE / starquakee).
- [ ] Update `package.json` with `description`, `license: "MIT"`, `repository` (`https://github.com/starquakee/Mem`), `homepage` (`https://github.com/starquakee/Mem#readme`), `bugs`, and `keywords` (`agent-memory`, `mcp`, `llm`, `coding-agent`, `dreaming`, `wiki`, `bm25`, `claude-code`, `codex`, `kimi-code`); keep `dependencies: {}` and `"files": ["dist", "web", "LICENSE", "README.md"]`.
- [ ] Add `.github/workflows/ci.yml` running on `push` (to `main`) and `pull_request` on `ubuntu-latest` with Node `22`: `npm ci`, `npm run typecheck`, `npm run build`, and `node --test ".test-build/test/unit/**/*.test.js" ".test-build/test/e2e/cli.test.js" ".test-build/test/e2e/demo.test.js" ".test-build/test/e2e/mcp.test.js"` (plus optional Python 3.12 compat job or step using `uv` so `compat-python.test.ts` runs in CI too!).
- [ ] Update `README.md` and `README.zh-CN.md` (concise, plain language, `ai-style` clean, no bold spam/emoji/em-dash chains) to mention the 11 MCP tools + MCP resources, `mem mcp --provider <kimi|claude|openai>`, and `mem search --include-stale`.
- [ ] Full `npm run typecheck`, `npm test`, `npm run build`, and `scripts/ralph/final-validation.sh` pass.

## Functional Requirements

- **FR-1:** External LLM Dreaming stages skip no-op work, bound payload sizes, and retry once with structured validation error feedback.
- **FR-2:** Batch Wiki writes rebuild `wiki/index.md` once per batch instead of per page.
- **FR-3:** `CLIDreamer` safely passes large prompts without hitting `ARG_MAX` and defaults to read-only CLI flags for `kimi`/`claude`.
- **FR-4:** `SearchEngine` excludes `stale` notes by default with an explicit `includeStale` opt-in across API, CLI, and MCP.
- **FR-5:** `mem mcp` exposes 11 tools (including Wiki read/list and feedback), MCP resources (`mem://memory`, `mem://wiki/<slug>`), and `--provider`.
- **FR-6:** Dashboard renders Notes with status filters and removes decorative blur/gradient slop.
- **FR-7:** Repository includes MIT `LICENSE`, complete npm metadata, and GitHub Actions CI.

## Validation

- Per-story gate (`scripts/ralph/validate.sh`): `npm run typecheck` + `npm run test:unit`, plus story-specific `validationCommands`.
- Final aggregate gate (`scripts/ralph/final-validation.sh`): `npm run typecheck`, `npm test`, `npm run build`, real CLI `init` + `demo --scenario all` + `status --json`, MCP E2E test, and `jq -e 'all(.userStories[]; .passes == true)' prd.json`.
- Real browser check on TS `mem serve` verifying the new Notes panel and clean styling.

## Risks

- **Search default change affecting existing tests:** Mitigated by keeping `includeStale: true` available for Python parity tests and explicitly checking `test/unit/search.test.ts` and `test/e2e/*`.
- **CLIDreamer read-only flags across CLI versions:** Mitigated by allowing explicit `command` overrides to bypass defaults verbatim, while pinning tested defaults (`kimi --agent explore`, `claude --permission-mode plan --disallowedTools Edit,Write,NotebookEdit`).
- **CI Python parity:** Using `astral-sh/setup-uv` in GitHub Actions lets `npm test` (including `compat-python.test.ts`) run unmodified in CI.
