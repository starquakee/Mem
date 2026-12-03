# PRD: Mem — Anthropic-Style 4-Layer Agent Memory & Dreaming Engine

## Introduction

Stateless LLM agents forget everything when a session ends. Naive file-based note-taking fails in two ways: hoarding volatile noise (Anthropic's Pokémon Red experiment: 413 files / 225 folders, 1 badge) and persisting unverified or wrong conclusions that poison every future session. Anthropic's *The components of agent memory* describes a four-layer memory hierarchy (Transcripts → Memory Notes → Wiki Representations → bounded Injected Context) maintained by two loops: lightweight online note-taking during work, and an offline "Dreaming" process that audits notes against raw transcripts, consolidates fragments into a linked wiki, and promotes/demotes knowledge within a strict context budget.

**Mem** (`agent-mem` package, `mem` CLI) implements this architecture as a local-first, zero-runtime-dependency Python library and CLI, plus reproducible E2E experiments and a local read-only web dashboard.

## References

- Anthropic Research: *The components of agent memory* — https://www.anthropic.com/research/components-of-agent-memory
- Chinese technical breakdown (小林coding): https://zhuanlan.zhihu.com/p/2108177370121348919
- Approved architecture & execution plan: `tasks/prd-agent-memory.md` (this document is the authoritative source of truth)
- Ralph file contracts: `prd.json`, `progress.txt`, `scripts/ralph/AGENTS.md`

## Decisions

- **Language & packaging:** Python `>=3.11`, targeting local Python `3.12` via `.python-version`. `src/` layout, package import name `mem`, distribution name `agent-mem`, console script `mem = "mem.cli:main"`. Build backend `hatchling` (or `setuptools`, whichever works offline with `uv`). Managed with `uv`.
- **Zero runtime dependencies:** The `mem` package under `src/mem/` must import ONLY the Python standard library. `pytest` and `ruff` are dev-only dependencies.
- **Storage layout (`.mem/` directory, `schema_version = 1`):**
  ```text
  .mem/
    manifest.json        # {"schema_version": 1, "created_at": ISO8601}
    config.json          # MemConfig fields (see below)
    MEMORY.md            # Layer 4: bounded injected context (UTF-8 Markdown)
    transcripts/<session_id>.jsonl  # Layer 1: append-only JSONL
    notes/<note_id>.md   # Layer 2: Markdown + strict frontmatter
    wiki/index.md        # Layer 3: generated table of contents
    wiki/<slug>.md       # Layer 3: topic pages with [[wiki-links]]
    runs/<run_id>.json   # Dreaming run reports + action log
    snapshots/<run_id>/  # Pre-dream backup of MEMORY.md, notes/, wiki/
  ```
- **Layer 1 Transcripts:** Append-only JSONL. Each event: `id` (`evt_000001`, per-session 1-based sequence), `session_id`, `seq` (int, 1-based), `timestamp` (ISO8601 UTC), `role` (`user|assistant|tool|system`), `kind` (`message|tool_call|tool_result|feedback`), `content` (str), `metadata` (dict), `prev_hash` (64 hex chars; genesis is 64 `'0'`s), `hash` (SHA-256 hex of canonical compact JSON `json.dumps(event_without_hash, sort_keys=True, separators=(",", ":"), ensure_ascii=False)`). Never rewrite existing transcript lines.
- **Layer 2 Memory Notes:** Markdown file with `---` fenced frontmatter parsed by a strict stdlib-only parser (support strings, ints, booleans, and inline lists `[a, b]` with JSON/double-quote or bare scalar items; reject malformed input with `ValueError`). Required fields: `id` (`note-<YYYYMMDD>-<6 hex>`), `created_at`, `updated_at`, `session_id`, `status` (`unverified|verified|stale`, default `unverified`), `tags` (list[str]), `source_events` (list of `"<session_id>:<event_id>"`), `use_count` (int, default `0`). Body is Markdown text below the second `---`.
- **Layer 3 Wiki:** Slugs match `^[a-z0-9][a-z0-9-]*$`. Wiki links use `[[slug]]` or `[[slug|Label]]`. Frontmatter: `slug`, `title`, `updated_at`, `source_notes` (list), `source_events` (list). Every page must retain verbatim/accurate provenance citations (`sess:evt` or `note-...`). **Borges map guard:** if `wiki_total_chars > borges_ratio_warn * source_total_chars` (default ratio `0.8`, when `source_total_chars >= 1000`), `status` and `dream` report a `borges_warning` so abstractions do not grow larger than the raw material.
- **Layer 4 Injected Context (`MEMORY.md`):** Hard limits default to `max_context_lines = 200` and `max_context_bytes = 25600` (UTF-8 bytes). `load_injected_context()` returns the content ONLY if within budget; if over budget, it raises `BudgetExceededError` (or returns structured violation info when `strict=False`) rather than silently truncating mid-line or dropping links. Dreaming must produce a complete `MEMORY.md` that fits the budget by demoting details to wiki pages and leaving one-line `[[slug]]` pointers.
- **Token estimation:** Deterministic stdlib `estimate_tokens(text)`: each CJK codepoint (`\u4e00-\u9fff`) counts as 1 token; remaining runs of `[A-Za-z0-9_]+` count as `ceil(len(run)/4)`; each other non-whitespace character counts as 1.
- **Search:** Stdlib BM25 (`k1=1.5`, `b=0.75`) over notes, wiki pages, and transcript events (transcripts optional via flag, default off unless requested, to avoid noise). Tokenizer: lowercase ASCII words `[a-z0-9_]+` plus single CJK characters. Optional 1-hop Wiki link expansion with `0.5x` score decay. Results packed under `--max-tokens` budget.
- **Prompt profiles:** `minimal` tells the agent *what memory is for* (capture reusable rules, verified facts, user preferences, pitfalls; ignore transient state visible in the environment) without rigid templates. `guided` adds explicit scaffolding for weaker models ("read memory before acting; state hypotheses; test against feedback/transcripts; mark verified vs unverified"). Never default to "record only failures".
- **Pluggable Dreamer (`mem.llm`):** `Dreamer` protocol `complete_json(stage: str, payload: dict) -> dict`. Three implementations:
  - `ScriptedDreamer`: deterministic, fixture/rule-driven provider for offline tests and `mem demo`.
  - `OpenAICompatibleDreamer`: stdlib `urllib.request` POST to `{base_url}/chat/completions` with `OPENAI_API_KEY`, `OPENAI_BASE_URL` (default `https://api.openai.com/v1`), `MEM_LLM_MODEL`; parses fenced or raw JSON, raises clear errors on HTTP/timeout.
  - `CLIDreamer`: subprocess (`kimi -p` or `claude -p`) with timeout, extracts JSON object from stdout.
- **Dreaming atomicity & safety:** A dream run (`mem dream`) executes `audit` → `consolidate` → `curate` in memory, validates every proposed write (valid slugs, valid note IDs, `MEMORY.md` budget, existing link targets after repairs), writes to a staging copy, snapshots the prior state to `.mem/snapshots/<run_id>/`, commits atomically, and writes `.mem/runs/<run_id>.json`. On any failure/validation error, original files remain untouched. `mem rollback <run_id>` restores the snapshot.
- **Web dashboard:** `mem serve` runs a local `http.server.ThreadingHTTPServer` bound to `127.0.0.1` (default port `8765`, `--port 0` picks a free port), serving `web/index.html` and read-only JSON endpoints (`/api/overview`, `/api/transcripts`, `/api/notes`, `/api/wiki`, `/api/runs`). Must set `Content-Security-Policy`, HTML-escape all stored user/agent content in JS (no `innerHTML` with raw memory text), and perform no mutations.
- **Commit convention:** `"{type}: {title} ({id})"`, e.g. `feat: add transcript store (US-003)` or `fix: ...`. English commit messages, no AI co-author or generated-by trailers.

## Goals

- Provide a working, local-first four-layer agent memory store (`mem init`, `mem log`, `mem note`, `mem context`, `mem search`, `mem status`).
- Implement offline Dreaming (`mem dream`) that demonstrably corrects wrong notes using transcripts, consolidates notes into a linked wiki, and enforces the `MEMORY.md` budget through promotion/demotion.
- Support safe rollback (`mem rollback <run_id>`) and full auditability of every dream run.
- Reproduce two flagship Anthropic experiments end-to-end via `mem demo` and automated E2E tests.
- Provide a clean, read-only local web dashboard (`mem serve`) to inspect the four layers, budget usage, wiki graph, and dream diffs.

## Non-Goals

- No model fine-tuning or weight updates.
- No in-session context compaction/summarization engine (that is session-local, not cross-session memory).
- No external vector database, embedding API requirement, or cloud service dependency.
- No system-level background daemon installation (cron/launchd); `mem dream` is invoked explicitly by the user or agent harness.
- No hardcoded "only record failures" rule or rigid mandatory note templates.
- No silent truncation of `MEMORY.md`, no destructive deletion of raw transcripts, no pushing to remote git remotes during the Ralph run.

## User Stories

### US-001: Project scaffolding, configuration, and core data models
**Description:** As a developer, I want the Python package skeleton, `uv` configuration, and typed core models so that all subsequent stories share one schema and toolchain.
**Owned Paths:** `pyproject.toml`, `.python-version`, `.gitignore`, `src/mem/__init__.py`, `src/mem/models.py`, `src/mem/config.py`, `tests/unit/__init__.py`, `tests/unit/test_models.py`
**Depends On:** `[]`
**Validation Commands:**
- `uv run ruff check src tests`
- `uv run pytest tests/unit/test_models.py -q`

**Acceptance Criteria:**
- [ ] `.python-version` pins `3.12`; `pyproject.toml` declares `requires-python = ">=3.11"`, zero runtime dependencies, dev dependencies `pytest` and `ruff`, script `mem = "mem.cli:main"`, and `src/` package discovery.
- [ ] `src/mem/config.py` defines `MemConfig` dataclass (`max_context_lines=200`, `max_context_bytes=25600`, `prompt_profile="minimal"`, `borges_ratio_warn=0.8`) with `to_dict()`, `from_dict()`, and validation rejecting non-positive limits or unknown `prompt_profile` (not in `{"minimal", "guided"}`).
- [ ] `src/mem/models.py` defines `TranscriptEvent`, `MemoryNote`, `WikiPage`, `SearchResult`, `DreamRun` dataclasses with `to_dict()`/`from_dict()` and validation (e.g. valid `status`, `role`, `kind`, slug regex `^[a-z0-9][a-z0-9-]*$`), plus `estimate_tokens(text: str) -> int` and `now_iso() -> str` (UTC ISO8601 with `Z`).
- [ ] Unit tests cover model round-trips, invalid enum/slug rejection, and `estimate_tokens` for English, Chinese, and mixed text.
- [ ] `uv run ruff check src tests` and `uv run pytest tests/unit/test_models.py -q` pass.

### US-002: Store layout, atomic writes, snapshots, and rollback
**Description:** As a maintainer, I want crash-safe file operations and pre-mutation snapshots so that a failed dream never corrupts the memory store.
**Owned Paths:** `src/mem/store.py`, `tests/unit/test_store.py`
**Depends On:** `["US-001"]`
**Validation Commands:**
- `uv run ruff check src tests`
- `uv run pytest tests/unit/test_store.py -q`

**Acceptance Criteria:**
- [ ] `MemStore(root: Path, mem_dir: str = ".mem")` initializes `.mem/` with `manifest.json` (`schema_version=1`), `config.json`, empty `MEMORY.md` (with a minimal `# Memory Index` header), and directories `transcripts/`, `notes/`, `wiki/`, `runs/`, `snapshots/`.
- [ ] `init()` is idempotent and refuses to downgrade an unsupported `schema_version != 1` (`SchemaVersionError`).
- [ ] `atomic_write_text(path, text)` writes to a temp file in the same directory and `os.replace`s it; `read_config()` / `write_config()` round-trip `MemConfig`.
- [ ] `create_snapshot(run_id)` copies `MEMORY.md`, `notes/`, and `wiki/` into `.mem/snapshots/<run_id>/`; `restore_snapshot(run_id)` restores them exactly (including removing files created after the snapshot); missing snapshot raises `SnapshotNotFoundError`.
- [ ] Unit tests verify idempotent init, schema mismatch rejection, atomic write, and snapshot/restore including deletion of post-snapshot files.
- [ ] `uv run ruff check src tests` and `uv run pytest tests/unit/test_store.py -q` pass.

### US-003: Layer 1 — Append-only Transcript log with hash chain
**Description:** As an agent, I want tamper-evident session transcripts so that Dreaming has a trustworthy ground truth to audit memories against.
**Owned Paths:** `src/mem/transcripts.py`, `tests/unit/test_transcripts.py`
**Depends On:** `["US-002"]`
**Validation Commands:**
- `uv run ruff check src tests`
- `uv run pytest tests/unit/test_transcripts.py -q`

**Acceptance Criteria:**
- [ ] `TranscriptStore(store)` appends events to `.mem/transcripts/<session_id>.jsonl` with sequential `seq` (1-based), `id = f"evt_{seq:06d}"`, `prev_hash` of the last event (64 `'0'`s for genesis), and canonical SHA-256 `hash`.
- [ ] Rejects invalid `session_id` (path traversal / separators) and invalid `role`/`kind`.
- [ ] Provides `list_sessions()`, `read_session(session_id)`, `get_event(ref: str)` where `ref` is `"<session_id>:<event_id>"`, `verify_chain(session_id) -> bool`, and `stats() -> dict` (`sessions`, `events`, `total_chars`, `estimated_tokens`).
- [ ] Tampering with an earlier line causes `verify_chain` to return `False`.
- [ ] Unit tests cover multi-session append, genesis/link hashes, `get_event`, invalid session rejection, and tamper detection.
- [ ] `uv run ruff check src tests` and `uv run pytest tests/unit/test_transcripts.py -q` pass.

### US-004: Layer 2 — Memory Notes with strict frontmatter and lifecycle
**Description:** As an agent, I want structured Markdown notes with verification status and source citations so that salient observations can be tracked from unverified guess to verified rule or stale memory.
**Owned Paths:** `src/mem/notes.py`, `tests/unit/test_notes.py`
**Depends On:** `["US-002"]`
**Validation Commands:**
- `uv run ruff check src tests`
- `uv run pytest tests/unit/test_notes.py -q`

**Acceptance Criteria:**
- [ ] Implements a stdlib-only frontmatter parser/serializer for `---` blocks supporting strings, ints, booleans, and inline lists `[a, b]` (quoted with JSON escapes or bare scalars); malformed frontmatter raises `ValueError`.
- [ ] `NoteStore(store)` provides `create(body, session_id, source_events=(), tags=(), status="unverified", note_id=None) -> MemoryNote`, `get(note_id)`, `list(status=None)`, `update(note_id, body=None, status=None, tags=None, source_events=None, increment_use=False)`, and `delete(note_id)`.
- [ ] Auto-generated IDs match `^note-\d{8}-[0-9a-f]{6}$`; `updated_at` changes on update; `increment_use=True` increments `use_count`.
- [ ] Rejects invalid `status`, unsafe `note_id` (path traversal), and empty/whitespace-only `body`.
- [ ] Unit tests cover frontmatter round-trip (including Chinese, quotes, lists), malformed frontmatter rejection, lifecycle transitions (`unverified` → `verified` / `stale`), `use_count`, and path traversal rejection.
- [ ] `uv run ruff check src tests` and `uv run pytest tests/unit/test_notes.py -q` pass.

### US-005: Layer 4 — Injected Context loader and hard budget guard
**Description:** As an agent harness, I want a strictly bounded `MEMORY.md` loader so that every new session gets high-signal context without blowing the 200-line / 25 KB budget.
**Owned Paths:** `src/mem/context.py`, `tests/unit/test_context.py`
**Depends On:** `["US-002"]`
**Validation Commands:**
- `uv run ruff check src tests`
- `uv run pytest tests/unit/test_context.py -q`

**Acceptance Criteria:**
- [ ] `ContextManager(store)` exposes `measure(text: str) -> BudgetUsage` (`lines`, `bytes`, `estimated_tokens`, `within_lines`, `within_bytes`, `within_budget`).
- [ ] `validate(text: str) -> None` raises `BudgetExceededError` (carrying `BudgetUsage`) when `lines > max_context_lines` or UTF-8 `bytes > max_context_bytes` (empty file has 0 lines; trailing newline does not add a phantom extra line, e.g. `"a\n"` is 1 line).
- [ ] `load(strict: bool = True) -> str` returns `MEMORY.md` verbatim when within budget; raises `BudgetExceededError` if `strict=True` and over budget (NEVER silently slices lines/bytes).
- [ ] `write(text: str)` validates budget before atomically writing `MEMORY.md`, so an over-budget write leaves the previous file untouched.
- [ ] `extract_links(text: str) -> list[str]` returns `[[slug]]` / `[[slug|Label]]` targets; `broken_links() -> list[str]` checks targets against existing `wiki/<slug>.md` files.
- [ ] Unit tests cover exact boundary (200 lines, 201 lines, 25600 bytes, 25601 bytes including multibyte UTF-8), no silent truncation, atomic rejection on `write`, and link extraction/broken-link detection.
- [ ] `uv run ruff check src tests` and `uv run pytest tests/unit/test_context.py -q` pass.

### US-006: Layer 3 — Wiki representations, link graph, and Borges bloat guard
**Description:** As an agent, I want linked topic pages with provenance and an auto-maintained index so that fragmented notes become a navigable knowledge map that stays smaller than its raw sources.
**Owned Paths:** `src/mem/wiki.py`, `tests/unit/test_wiki.py`
**Depends On:** `["US-004"]`
**Validation Commands:**
- `uv run ruff check src tests`
- `uv run pytest tests/unit/test_wiki.py -q`

**Acceptance Criteria:**
- [ ] `WikiStore(store)` provides `upsert(slug, title, body, source_notes=(), source_events=()) -> WikiPage`, `get(slug)`, `list()`, `delete(slug)`, and `rebuild_index() -> str` writing `wiki/index.md` sorted alphabetically with first non-heading line as summary and outbound link counts.
- [ ] Extracts `[[slug]]` and `[[slug|Label]]` links; `graph() -> dict` returns `{"nodes": [{"slug", "title"}], "edges": [{"source", "target"}]}`; `dangling_links() -> list[dict]` reports links pointing to non-existent slugs (excluding `index`).
- [ ] `repair_links(mapping: dict[str, str]) -> int` rewrites dangling `[[old]]` targets to `[[new]]` across pages and `MEMORY.md`, returning count of replacements, then rebuilds `index.md`.
- [ ] `bloat_check() -> dict` computes `wiki_chars`, `source_chars` (notes + transcripts), `ratio`, and `borges_warning: bool` when `source_chars >= 1000` and `ratio > config.borges_ratio_warn`.
- [ ] Every `upsert` / `delete` / `repair_links` keeps `wiki/index.md` up to date; invalid slugs (uppercase, underscores, `..`, reserved `index`) are rejected.
- [ ] Unit tests cover CRUD + index sync, graph & dangling detection, link repair (including label preservation), invalid slug rejection, and Borges warning trigger.
- [ ] `uv run ruff check src tests` and `uv run pytest tests/unit/test_wiki.py -q` pass.

### US-007: Hybrid retrieval — BM25 lexical search with Wiki graph expansion
**Description:** As an agent, I want fast local search combined with wiki link traversal and token-budgeted packing so that I can find relevant knowledge across layers without loading everything.
**Owned Paths:** `src/mem/search.py`, `tests/unit/test_search.py`
**Depends On:** `["US-003", "US-004", "US-006"]`
**Validation Commands:**
- `uv run ruff check src tests`
- `uv run pytest tests/unit/test_search.py -q`

**Acceptance Criteria:**
- [ ] Implements BM25 (`k1=1.5`, `b=0.75`) over documents `note:<id>`, `wiki:<slug>`, and optionally `transcript:<session>:<event_id>` (`include_transcripts=False` by default).
- [ ] Tokenizer handles lowercase ASCII words and single CJK characters so both English and Chinese queries match.
- [ ] `SearchEngine(store).query(text, limit=10, include_transcripts=False, expand_wiki=True, max_tokens=2000) -> list[SearchResult]`: wiki hits pull 1-hop linked wiki pages at `0.5 * parent_score` (no duplicates; highest score wins); results sorted by descending score then stable ID.
- [ ] Zero results for empty/whitespace query or zero-score terms; total packed snippet tokens never exceed `max_tokens` (truncates individual snippet at a word/char boundary with `…` if needed to fit).
- [ ] `SearchResult` includes `doc_id`, `layer` (`note|wiki|transcript`), `title`, `snippet`, `score`, and `source_events`.
- [ ] Unit tests cover BM25 ranking relevance, Chinese query matching, wiki 1-hop expansion without duplicates, transcript opt-in, empty query, and token budget enforcement.
- [ ] `uv run ruff check src tests` and `uv run pytest tests/unit/test_search.py -q` pass.

### US-008: Online capture helpers and minimal vs guided prompt profiles
**Description:** As an agent developer, I want session-start context bundles and lightweight prompt profiles so that strong models judge salience freely while weaker models get read-and-verify scaffolding.
**Owned Paths:** `src/mem/prompts.py`, `src/mem/capture.py`, `tests/unit/test_capture.py`
**Depends On:** `["US-003", "US-004", "US-005", "US-007"]`
**Validation Commands:**
- `uv run ruff check src tests`
- `uv run pytest tests/unit/test_capture.py -q`

**Acceptance Criteria:**
- [ ] `get_prompt_profile(profile: str) -> str`: `minimal` explains what memory is for (reusable rules, verified facts with provenance, user preferences, pitfalls; skip volatile screen/env state) without rigid templates; `guided` additionally instructs reading memory first, stating hypotheses, testing them, and marking `verified` vs `unverified`. Neither profile restricts notes to failures only.
- [ ] `SessionCapture(store).session_start(profile=None) -> dict` returns `{"memory_md": str, "prompt": str, "budget": BudgetUsage, "warnings": list[str]}` (over-budget `MEMORY.md` adds a warning and returns empty `memory_md` rather than crashing session start).
- [ ] `record_event(session_id, role, kind, content, metadata=None)` appends to transcripts; `record_note(body, session_id, source_events=(), tags=(), verified=False)` creates a note; `record_feedback(session_id, content, correct: bool, note_ids=())` logs a `feedback` event and marks cited notes `verified` when `correct=True` or `stale` when `correct=False`.
- [ ] Unit tests verify prompt profile differences (guided mentions verify/read-before-acting; neither says "only failures"), session_start within/over budget, and feedback-driven note status transitions.
- [ ] `uv run ruff check src tests` and `uv run pytest tests/unit/test_capture.py -q` pass.

### US-009: Pluggable LLM Dreamer providers (Scripted, OpenAI-compatible, CLI)
**Description:** As a user, I want interchangeable Dreamer backends so that tests and demos run deterministically offline while real consolidation can use an OpenAI-compatible API or my local agent CLI.
**Owned Paths:** `src/mem/llm/__init__.py`, `src/mem/llm/base.py`, `src/mem/llm/scripted.py`, `src/mem/llm/openai_compat.py`, `src/mem/llm/cli.py`, `tests/unit/test_llm.py`
**Depends On:** `["US-001"]`
**Validation Commands:**
- `uv run ruff check src tests`
- `uv run pytest tests/unit/test_llm.py -q`

**Acceptance Criteria:**
- [ ] `base.py` defines `Dreamer` protocol (`complete_json(stage: str, payload: dict) -> dict`), `DreamerError`, and `extract_json(text: str) -> dict` that parses raw JSON or ```json fenced blocks and rejects non-object JSON.
- [ ] `scripted.py` implements `ScriptedDreamer(handlers: dict[str, Callable[[dict], dict]] | None = None)` returning registered stage handlers or sensible empty defaults (`{"corrections": []}`, `{"pages": [], "archive_notes": [], "link_repairs": []}`, `{"memory_md": payload.get("current_memory_md", ""), "promoted": [], "demoted": []}`).
- [ ] `openai_compat.py` implements `OpenAICompatibleDreamer(model=None, base_url=None, api_key=None, timeout=60)` using ONLY `urllib.request` against `{base_url}/chat/completions` (reading `MEM_LLM_MODEL`, `OPENAI_BASE_URL`, `OPENAI_API_KEY`); raises `DreamerError` on missing key/model, HTTP error, or timeout. Must be unit-testable via mocked `urllib.request.urlopen` without network.
- [ ] `cli.py` implements `CLIDreamer(command: list[str] | None = None, timeout=300)` running `kimi -p <prompt>` (or `claude -p <prompt>`) via `subprocess.run`, raising `DreamerError` on non-zero exit/timeout, parsing stdout with `extract_json`. `create_dreamer(provider: str, **kwargs)` factory supports `"scripted"`, `"openai"`, `"kimi"`, `"claude"`.
- [ ] Unit tests cover `extract_json` (raw, fenced, invalid), `ScriptedDreamer` defaults & custom handlers, mocked OpenAI HTTP success/error/missing-key, and mocked subprocess CLI success/failure.
- [ ] `uv run ruff check src tests` and `uv run pytest tests/unit/test_llm.py -q` pass.

### US-010: Dreaming Stage 1 — Transcript audit and contradiction repair
**Description:** As an agent, I want offline auditing that checks my notes against raw transcript events so that wrong in-session notes (like the Mt. Moon east/west mistake) are corrected before poisoning future sessions.
**Owned Paths:** `src/mem/dream_audit.py`, `tests/unit/test_dream_audit.py`
**Depends On:** `["US-003", "US-004", "US-009"]`
**Validation Commands:**
- `uv run ruff check src tests`
- `uv run pytest tests/unit/test_dream_audit.py -q`

**Acceptance Criteria:**
- [ ] `audit_notes(store, dreamer) -> AuditResult`: sends active (`unverified`/`verified`) notes with their resolved `source_events` transcript contents to `dreamer.complete_json("audit", payload)`.
- [ ] Expects `{"corrections": [{"note_id", "new_body", "new_status", "reason", "evidence_event"}]}`; validates `note_id` exists, `new_status` in `{"verified", "stale", "unverified"}`, non-empty `new_body`, and `evidence_event` resolves to an existing transcript event.
- [ ] Applies valid corrections via `NoteStore.update` (appending `evidence_event` to `source_events` if missing); invalid correction entries are rejected with a structured error (no partial silent corruption).
- [ ] Deterministic rule check included when `dreamer` is `ScriptedDreamer` without a custom handler: if a note cites transcript events containing an explicit `Correction: <old> -> <new>` or contradictory ground-truth metadata `metadata.correction = {"contains": "...", "replace_with": "...", "reason": "..."}`, applies it deterministically.
- [ ] Returns `AuditResult` (`checked`, `corrected`, `items: list[dict]`) recording old/new body, reason, and evidence.
- [ ] Unit tests cover LLM-proposed correction application, invalid note/event rejection, and deterministic `ScriptedDreamer` correction of an east/west landmark mistake against a transcript.
- [ ] `uv run ruff check src tests` and `uv run pytest tests/unit/test_dream_audit.py -q` pass.

### US-011: Dreaming Stages 2 & 3 — Wiki consolidation and bounded promotion/demotion
**Description:** As an agent, I want Dreaming to weave verified notes into a linked wiki and keep `MEMORY.md` small by promoting high-value rules and demoting verbose details with links left behind.
**Owned Paths:** `src/mem/dream_consolidate.py`, `src/mem/dream_curate.py`, `tests/unit/test_dream_consolidate.py`, `tests/unit/test_dream_curate.py`
**Depends On:** `["US-005", "US-006", "US-009"]`
**Validation Commands:**
- `uv run ruff check src tests`
- `uv run pytest tests/unit/test_dream_consolidate.py tests/unit/test_dream_curate.py -q`

**Acceptance Criteria:**
- [ ] `consolidate_wiki(store, dreamer) -> ConsolidateResult`: sends active notes + existing wiki pages to `dreamer.complete_json("consolidate", payload)`; applies validated `pages` (`upsert` with `source_notes`/`source_events`), `archive_notes` (marks consolidated source notes `stale` ONLY after their content is represented in a cited wiki page), and `link_repairs`. Default `ScriptedDreamer` groups active notes by primary tag into `wiki/<tag>.md` pages (valid slug, `general` fallback) with `[[...]]` links between co-cited pages and citations to `note_id` + `source_events`.
- [ ] `curate_context(store, dreamer) -> CurateResult`: scores candidates (`verified` status, `use_count`, recency, citation count), requests `dreamer.complete_json("curate", payload)`, and validates the returned `memory_md` via `ContextManager.validate` and broken-link check before writing.
- [ ] Default `ScriptedDreamer` curator deterministically renders top rules/summaries plus one-line `- [[slug]] — <summary>` pointers within `max_context_lines` and `max_context_bytes`, demoting overflow details to existing/new wiki pages so `MEMORY.md` NEVER exceeds budget even with 300+ notes.
- [ ] If an external Dreamer returns over-budget `memory_md` or dangling `[[links]]`, raises `DreamerError` / `BudgetExceededError` without writing `MEMORY.md`.
- [ ] Unit tests cover tag-based wiki consolidation + archival, link repair, deterministic curation of 300+ notes staying within 200 lines / 25600 bytes, and rejection of over-budget LLM output.
- [ ] `uv run ruff check src tests` and `uv run pytest tests/unit/test_dream_consolidate.py tests/unit/test_dream_curate.py -q` pass.

### US-012: Dream orchestrator with atomic staging/rollback and full `mem` CLI
**Description:** As a user, I want a single `mem` command suite and an atomic `mem dream` pipeline with run reports and rollback so that I can operate the memory system safely from the terminal.
**Owned Paths:** `src/mem/dream.py`, `src/mem/cli.py`, `tests/unit/test_dream.py`, `tests/e2e/__init__.py`, `tests/e2e/test_cli_workflow.py`
**Depends On:** `["US-008", "US-010", "US-011"]`
**Validation Commands:**
- `uv run ruff check src tests`
- `uv run pytest tests/unit/test_dream.py tests/e2e/test_cli_workflow.py -q`

**Acceptance Criteria:**
- [ ] `run_dream(store, dreamer) -> DreamRun`: snapshots current state to `snapshots/<run_id>/`, copies mutable layers to a temp staging store, runs `audit` → `consolidate` → `curate` on staging; if any stage fails validation, aborts leaving the live store untouched; if green, atomically replaces `MEMORY.md`, `notes/`, `wiki/` and writes `runs/<run_id>.json` (stages, counts, before/after `MEMORY.md`, bloat check, snapshot id).
- [ ] `rollback_dream(store, run_id)` restores the snapshot and records the rollback in the run report.
- [ ] `mem` CLI (`argparse`, exit code 0 on success, non-zero with stderr message on error) supports `--root PATH` (default cwd) and subcommands:
  - `init`
  - `log <session_id> --role ROLE --kind KIND --content TEXT [--metadata JSON]`
  - `note add --session ID --body TEXT [--status S] [--tags a,b] [--source sess:evt,...]` / `note list [--status S]`
  - `context` (prints `MEMORY.md` + budget summary to stderr or `--json`)
  - `search <query> [--limit N] [--max-tokens N] [--include-transcripts] [--no-expand]`
  - `dream [--provider scripted|openai|kimi|claude] [--json]`
  - `rollback <run_id>`
  - `status [--json]` (counts per layer, `MEMORY.md` usage, dangling links, Borges warning, last dream run)
  - `prompt [--profile minimal|guided]`
- [ ] E2E subprocess test (`uv run mem ...` or `python -m mem.cli ...` in a temp dir) exercises `init` → `log` → `note add` → `dream` → `status` → `rollback` → `search`.
- [ ] `uv run ruff check src tests` and `uv run pytest tests/unit/test_dream.py tests/e2e/test_cli_workflow.py -q` pass.

### US-013: E2E benchmark reproductions — Mt. Moon correction & CL-Bench continual learning
**Description:** As a reader of the Anthropic post, I want reproducible demo scenarios so that I can see wrong-note correction and cross-session learning work end-to-end without needing API keys.
**Owned Paths:** `src/mem/demo.py`, `tests/e2e/test_mt_moon_correction.py`, `tests/e2e/test_continual_learning.py`
**Depends On:** `["US-012"]`
**Validation Commands:**
- `uv run ruff check src tests`
- `uv run pytest tests/e2e/test_mt_moon_correction.py tests/e2e/test_continual_learning.py -q`

**Acceptance Criteria:**
- [ ] `run_mt_moon_demo(root: Path) -> dict` in `src/mem/demo.py`: Session 1 logs walking out of the PokeCenter at the WEST entrance of Mt. Moon, erroneously writes note "PokeCenter is on the east side", hits the one-way ledge 3 times; transcript records ground truth with correction metadata. Run `run_dream` with `ScriptedDreamer`; verify the note is corrected to west (status `verified`, citing the transcript), wiki reflects the corrected route, and Session 2 `session_start()` context contains no "east side" claim and does contain the corrected Mt. Moon route.
- [ ] `run_continual_learning_demo(root: Path, questions: int = 40) -> dict`: simulates independent QA sessions with grader feedback across recurring database/rule patterns plus 300+ noisy/distinct notes; verifies that verified rules are promoted/accessible via `session_start()` + `search()`, later-session accuracy improves over the stateless baseline, and `MEMORY.md` remains within 200 lines / 25600 bytes after multiple dream rounds.
- [ ] `mem demo [--scenario all|mt-moon|continual-learning] [--root PATH]` runs the scenario(s) against `.mem/` (or a fresh subdir when requested) and prints a human-readable summary + key metrics, exiting 0 only when scenario assertions hold.
- [ ] E2E tests execute both scenarios and assert their post-conditions.
- [ ] `uv run ruff check src tests` and `uv run pytest tests/e2e/test_mt_moon_correction.py tests/e2e/test_continual_learning.py -q` pass.

### US-014: Local read-only Web Dashboard (`mem serve`) and README
**Description:** As a user, I want a local browser dashboard and clear documentation so that I can visually inspect the four memory layers, `MEMORY.md` budget, wiki graph, and dream diffs.
**Owned Paths:** `src/mem/web.py`, `web/index.html`, `tests/unit/test_web.py`, `README.md`
**Depends On:** `["US-013"]`
**Validation Commands:**
- `uv run ruff check src tests`
- `uv run pytest tests/unit/test_web.py -q`
- `uv run pytest -q`

**Acceptance Criteria:**
- [ ] `src/mem/web.py` serves `web/index.html` at `/` and read-only JSON endpoints `/api/overview` (counts, budget, bloat warning), `/api/transcripts`, `/api/notes`, `/api/wiki` (pages + graph + dangling links), and `/api/runs` (dream reports with before/after `memory_md`) on `127.0.0.1`; non-GET requests return 405; unknown paths return 404.
- [ ] `mem serve [--port 8765] [--root PATH]` starts the server; `--port 0` binds an ephemeral port and prints the actual `http://127.0.0.1:<port>` URL.
- [ ] `web/index.html` is a self-contained, high-craft dashboard (clean typography, responsive layout, no external CDN dependencies) showing: (1) four-layer cards with counts, (2) `MEMORY.md` line/byte budget meters and rendered content, (3) interactive Wiki link graph (SVG/canvas) + page reader, (4) transcript timeline, and (5) Dream run list with before/after diff. All dynamic text inserted via `textContent`/DOM APIs (XSS-safe).
- [ ] `tests/unit/test_web.py` uses `urllib.request` against an ephemeral server on a temp store to verify all endpoints return 200 valid JSON, POST returns 405, and `/` serves the HTML.
- [ ] `README.md` explains the four layers, quickstart (`uv run mem init`, `log`, `note`, `dream`, `demo`, `serve`), LLM provider configuration, safety/rollback, and test commands.
- [ ] Verify in browser using the desktop browser MCP (`mcp__desktop_browser__run`): open the running `mem serve` URL on a populated demo store and confirm all five dashboard sections render data.
- [ ] `uv run ruff check src tests` and `uv run pytest -q` pass.

## Functional Requirements

- **FR-1:** The system must initialize and persist a versioned `.mem/` store with subdirectories for transcripts, notes, wiki, dream runs, and snapshots.
- **FR-2:** The system must record session events as append-only JSONL with per-session sequence numbers and SHA-256 hash chaining, and detect tampering.
- **FR-3:** The system must create, read, update, and list Markdown memory notes with `unverified`, `verified`, and `stale` statuses, `use_count`, tags, and transcript event citations.
- **FR-4:** The system must enforce `MEMORY.md` limits of 200 lines and 25,600 UTF-8 bytes (configurable via `config.json`), rejecting over-budget writes rather than silently truncating.
- **FR-5:** The system must maintain linked Markdown wiki pages (`[[slug]]`), an auto-generated `wiki/index.md`, dangling-link detection/repair, and a Borges bloat warning when wiki size exceeds `borges_ratio_warn` (default 0.8) of source size.
- **FR-6:** The system must provide BM25 lexical search across notes/wiki (and optionally transcripts) with 1-hop wiki link expansion and token-budgeted result packing.
- **FR-7:** The system must provide `minimal` and `guided` online prompt profiles and a `session_start()` bundle combining bounded `MEMORY.md` with the chosen profile.
- **FR-8:** The system must provide `ScriptedDreamer`, `OpenAICompatibleDreamer` (stdlib HTTP), and `CLIDreamer` (`kimi`/`claude`) behind one `Dreamer` interface.
- **FR-9:** `mem dream` must execute transcript auditing, wiki consolidation, and bounded context curation in an isolated staging area, snapshotting beforehand and leaving the live store unchanged on failure.
- **FR-10:** `mem rollback <run_id>` must restore the exact pre-dream state of `MEMORY.md`, `notes/`, and `wiki/`.
- **FR-11:** `mem demo` must reproduce the Mt. Moon wrong-note correction and a multi-session continual-learning improvement within the `MEMORY.md` budget.
- **FR-12:** `mem serve` must expose a read-only local HTTP dashboard visualizing all four layers, budget usage, wiki graph, transcripts, and dream diffs without XSS vulnerabilities.

## Validation

- **Fast per-story gate (`scripts/ralph/validate.sh`):**
  ```bash
  uv run ruff check src tests
  uv run pytest tests/unit -q
  ```
  Plus each story's focused `validationCommands` listed above.
- **Final aggregate gate (`scripts/ralph/final-validation.sh`):**
  ```bash
  uv run ruff check src tests
  uv run pytest -q
  DEMO_DIR="$(mktemp -d)"
  trap 'rm -rf "$DEMO_DIR"' EXIT
  uv run mem --root "$DEMO_DIR" init
  uv run mem --root "$DEMO_DIR" demo --scenario all
  uv run mem --root "$DEMO_DIR" status --json
  jq -e 'all(.userStories[]; .passes == true)' prd.json
  ```
- **Real browser verification:** Start `uv run mem --root <demo-dir> serve --port 8765`, open `http://127.0.0.1:8765` in the desktop browser, and verify the four-layer overview, budget meters, wiki graph, transcripts, and dream diff views render real demo data.

## Risks

- **LLM hallucination / malformed JSON during Dreaming:** Mitigated by strict JSON extraction, schema/provenance validation on every proposed action, staging isolation, and pre-dream snapshots + rollback.
- **`MEMORY.md` context bloat:** Mitigated by hard line/byte validation on every write and deterministic demotion of low-priority details into wiki pages.
- **Wiki growing larger than raw sources ("Borges map"):** Mitigated by `bloat_check()` surfaced in `mem status`, dream reports, and the dashboard.
- **Concurrent writes to JSONL/notes:** Mitigated by per-session append files and atomic `os.replace` writes; multi-process concurrent dreaming is guarded by a lockfile in `.mem/`.
- **Offline CI/test environment:** All tests and demos use `ScriptedDreamer` and mocked HTTP/subprocess calls; no external network or API key is required to pass validation.

## Success Metrics

- 100% of unit and E2E tests pass with zero runtime third-party dependencies.
- Mt. Moon demo corrects the erroneous east-side note to west with transcript provenance, and the next session's injected context contains the corrected route.
- Continual-learning demo improves answer accuracy across sessions while keeping `MEMORY.md` ≤ 200 lines and ≤ 25,600 bytes after 300+ notes and multiple dream rounds.
- A failed/over-budget dream run leaves the live `.mem/` store byte-for-byte unchanged.
- Local dashboard loads in the browser and renders all five views from the live store without console errors.
