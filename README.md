# Mem — Anthropic-Style 4-Layer Agent Memory & Dreaming Engine

**Mem** (`agent-mem` package, `mem` CLI) is a local-first, **zero-runtime-dependency** Python library and CLI implementing the four-layer agent memory hierarchy described in Anthropic's *The components of agent memory*, plus an offline **Dreaming** engine, reproducible E2E benchmarks, and a read-only local web dashboard.

Stateless agents forget everything between sessions, while naive file-based note-taking either hoards volatile noise or persists unverified mistakes that poison future sessions. Mem separates raw ground truth, salient notes, linked abstractions, and bounded injected context — and maintains them with two complementary loops.

## The Four Memory Layers

| Layer | Name | On-disk location | Purpose & invariants |
| --- | --- | --- | --- |
| **1** | **Transcripts** | `.mem/transcripts/<session_id>.jsonl` | Append-only session event log (`user` / `assistant` / `tool` / `system`). Each event links to the previous event via a canonical SHA-256 hash chain (`prev_hash` / `hash`) so tampering is detectable. Existing lines are never rewritten. |
| **2** | **Memory Notes** | `.mem/notes/<note_id>.md` | Salient observations in Markdown with strict stdlib frontmatter. Tracks `status` (`unverified` → `verified` / `stale`), `tags`, `source_events` (`<session_id>:<event_id>` citations), and `use_count`. |
| **3** | **Wiki Representations** | `.mem/wiki/<slug>.md`, `.mem/wiki/index.md` | Consolidated topic pages linked with `[[slug]]` or `[[slug\|Label]]`, retaining note and transcript provenance. Auto-maintained index, dangling-link detection/repair, and a **Borges map bloat guard** warning when wiki size exceeds `borges_ratio_warn` (default `0.8`) of raw source size. |
| **4** | **Injected Context** | `.mem/MEMORY.md` | High-signal context loaded at session start. Hard budget (default **200 lines / 25,600 UTF-8 bytes**). Over-budget content raises `BudgetExceededError` — it is **never silently truncated**. |

All state lives in a versioned `.mem/` directory (`schema_version = 1`) under your project root:

```text
.mem/
  manifest.json        # {"schema_version": 1, "created_at": ISO8601}
  config.json          # max_context_lines, max_context_bytes, prompt_profile, borges_ratio_warn
  MEMORY.md            # Layer 4: bounded injected context
  transcripts/         # Layer 1: <session_id>.jsonl
  notes/               # Layer 2: <note_id>.md
  wiki/                # Layer 3: index.md + <slug>.md
  runs/<run_id>.json   # Dream run reports (stages, counts, before/after MEMORY.md, actions)
  snapshots/<run_id>/  # Pre-dream backup of MEMORY.md, notes/, wiki/
```

## Online & Offline Loops

### Online loop (during work)

1. **Session start:** `SessionCapture(store).session_start()` loads bounded `MEMORY.md` plus a prompt profile:
   - `minimal` explains what memory is for (reusable rules, verified facts with provenance, user preferences, pitfalls) without rigid templates.
   - `guided` adds scaffolding for weaker models: read memory first, state hypotheses, test against feedback/transcripts, and mark `verified` vs `unverified`.
2. **Capture:** Append raw events to Layer 1 (`mem log` / `record_event`) and record lightweight Layer 2 notes (`mem note add` / `record_note`).
3. **Feedback & retrieval:** `record_feedback` logs grader/user feedback and marks cited notes `verified` (correct) or `stale` (incorrect). `mem search` runs local BM25 over notes and wiki (optionally transcripts) with 1-hop wiki link expansion and token-budgeted snippet packing.

### Offline loop (Dreaming)

`mem dream` runs three stages in an isolated staging copy of the store:

1. **`audit`:** Checks active notes against their cited transcript events (and later same-session ground truth), repairing contradictions before they poison future sessions.
2. **`consolidate`:** Weaves active notes into linked Layer 3 wiki pages with citations, repairs links, and marks represented source notes `stale` only after consolidation.
3. **`curate`:** Scores candidates (verification status, usage, citations, recency), promotes high-value rules, and demotes verbose details into one-line `- [[slug]] — summary` pointers so `MEMORY.md` always fits the hard budget.

## Quickstart

Requires Python `>=3.11` (`.python-version` pins `3.12`) and [`uv`](https://docs.astral.sh/uv/).

```bash
# Clone / enter the repo and sync dev tools (pytest, ruff)
uv sync

# 1. Initialize .mem/ in the current directory (or pass --root PATH)
uv run mem init

# 2. Log raw transcript events (Layer 1)
uv run mem log sess-1 --role user --kind message \
  --content "Remember: PostgreSQL NULL checks must use IS NULL, not = NULL."
uv run mem log sess-1 --role system --kind feedback \
  --content "Confirmed: WHERE deleted_at = NULL returns no rows." \
  --metadata '{"answer_key": "IS NULL"}'

# 3. Record a salient memory note citing transcript events (Layer 2)
uv run mem note add --session sess-1 \
  --body "SQL NULL comparison: use IS NULL / IS NOT NULL in WHERE clauses." \
  --tags database,sql --source sess-1:evt_000001,sess-1:evt_000002
uv run mem note list

# 4. Run offline Dreaming (audit -> consolidate -> curate) with the offline ScriptedDreamer
uv run mem dream

# 5. Inspect bounded context (Layer 4), hybrid search, and overall status
uv run mem context
uv run mem search "postgres null check"
uv run mem status

# 6. Run the reproducible E2E demo scenarios (use a fresh --root directory)
uv run mem --root /tmp/mem-demo init
uv run mem --root /tmp/mem-demo demo --scenario all   # or: mt-moon | continual-learning

# 7. Open the local read-only web dashboard
uv run mem --root /tmp/mem-demo serve --port 8765
```

To install the `mem` executable onto your PATH instead of prefixing with `uv run`, run `pip install -e .` inside a virtualenv (or `uv tool install --editable .`). Note: `mem serve` reads `web/index.html` from the source checkout, so run it via `uv run mem` or an editable/source install rather than a non-editable wheel install. Every command accepts `--root PATH` (default: current working directory); most inspection commands also accept `--json`.

### CLI command summary

| Command | Description |
| --- | --- |
| `mem init` | Initialize `.mem/` with manifest, config, directories, and empty `MEMORY.md`. |
| `mem log <session_id> --role ROLE --kind KIND --content TEXT [--metadata JSON]` | Append a hash-chained transcript event. |
| `mem note add --session ID --body TEXT [--status S] [--tags a,b] [--source sess:evt,...]` | Create a memory note. |
| `mem note list [--status S]` | List notes, optionally filtered by `unverified`, `verified`, or `stale`. |
| `mem context [--json]` | Print `MEMORY.md` and budget usage; fails if over budget. |
| `mem search <query> [--limit N] [--max-tokens N] [--include-transcripts] [--no-expand]` | Hybrid BM25 + 1-hop wiki search. |
| `mem dream [--provider scripted\|openai\|kimi\|claude] [--json]` | Run the offline Dreaming pipeline. |
| `mem rollback <run_id>` | Restore the pre-dream snapshot for a run. |
| `mem status [--json]` | Layer counts, `MEMORY.md` budget, dangling links, Borges warning, last run. |
| `mem prompt [--profile minimal\|guided]` | Print an online prompt profile. |
| `mem demo [--scenario all\|mt-moon\|continual-learning]` | Run E2E benchmark reproductions. |
| `mem serve [--host 127.0.0.1] [--port 8765]` | Serve the read-only web dashboard (`--port 0` picks a free port). |

## Web Dashboard (`mem serve`)

```bash
uv run mem --root /path/to/project serve --host 127.0.0.1 --port 8765
# Or bind an ephemeral free port and print the actual http://127.0.0.1:<port> URL:
uv run mem --root /path/to/project serve --port 0
```

The dashboard is a single self-contained page (`web/index.html`, no external CDN/font/script requests) with five views:

1. **Four-layer overview cards** — event/session/token counts, note lifecycle breakdown, wiki size & Borges ratio, and injected-context status.
2. **`MEMORY.md` budget & viewer** — line and UTF-8 byte meters against configured hard limits, broken-link warnings, and clickable `[[wiki-links]]`.
3. **Interactive Wiki link graph** — force-directed SVG topology with clickable/draggable nodes, zoom/pan, dangling-target markers, and a page reader showing body and note/transcript provenance.
4. **Transcript timeline** — per-session event stream with role/kind badges, metadata, and SHA-256 hash-chain verification status.
5. **Dream run history & diff** — stage metrics (audit / consolidate / curate) and a line-level before/after diff of `MEMORY.md` for each run.

### Read-only HTTP API & security

- `GET /` serves `web/index.html`.
- `GET /api/overview` returns layer counts, budget usage, `MEMORY.md` text, broken/dangling links, and Borges bloat status.
- `GET /api/transcripts` returns per-session events and hash-chain validity.
- `GET /api/notes` returns all memory notes with frontmatter metadata.
- `GET /api/wiki` returns topic pages, the link graph (`nodes` + `edges`), dangling links, and bloat check.
- `GET /api/runs` returns dream run reports (newest first) including `before_memory_md` and `after_memory_md`.
- **Read-only:** Any non-GET method returns `405 Method Not Allowed`; unknown paths return `404`.
- **Headers & XSS safety:** Every response sets `Content-Security-Policy` (allowing only the page's own inline `<script>`/`<style>` blocks by SHA-256 hash — no `'unsafe-inline'`), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store`. All stored content is rendered via `textContent` / DOM APIs, never `innerHTML`.

## Configuring Dreamer LLM Providers

Pass `--provider` to `mem dream` (default: `scripted`). Programmatically, use `mem.llm.create_dreamer(provider, **kwargs)` or instantiate a backend directly.

### 1. `ScriptedDreamer` (`--provider scripted`, default)

Deterministic, rule/fixture-driven backend that runs fully offline with no API keys. Used by unit tests, CI, and `mem demo`. It detects explicit transcript corrections (`Correction: <old> -> <new>` or `metadata.correction`), groups notes by primary tag into wiki pages, and curates `MEMORY.md` deterministically.

```python
from mem.llm import ScriptedDreamer
dreamer = ScriptedDreamer()
```

### 2. `OpenAICompatibleDreamer` (`--provider openai`)

Calls any OpenAI-compatible `{base_url}/chat/completions` endpoint using only stdlib `urllib.request`.

| Environment variable | Required | Default | Description |
| --- | --- | --- | --- |
| `OPENAI_API_KEY` | Yes | — | Bearer token sent in `Authorization`. |
| `MEM_LLM_MODEL` | Yes | — | Model name passed in the request body. |
| `OPENAI_BASE_URL` | No | `https://api.openai.com/v1` | API base URL (trailing `/` stripped). |

```bash
export OPENAI_API_KEY="sk-..."
export MEM_LLM_MODEL="gpt-4o-mini"
# Optional for local/compatible gateways (Ollama, vLLM, Azure proxy, etc.):
export OPENAI_BASE_URL="http://127.0.0.1:11434/v1"

uv run mem dream --provider openai
```

```python
from mem.llm import OpenAICompatibleDreamer
dreamer = OpenAICompatibleDreamer(model="gpt-4o-mini", timeout=60)
```

### 3. `CLIDreamer` (`--provider kimi` or `--provider claude`)

Delegates each Dreaming stage to an installed, authenticated local agent CLI by running `kimi -p <prompt>` or `claude -p <prompt>` (default timeout: 300s) and extracting the JSON object from stdout.

```bash
uv run mem dream --provider kimi     # runs: kimi -p <prompt>
uv run mem dream --provider claude   # runs: claude -p <prompt>
```

```python
from mem.llm import CLIDreamer
dreamer = CLIDreamer(command=["kimi"], timeout=300)
```

Every Dreamer implements `complete_json(stage: str, payload: dict) -> dict`. Regardless of provider, all proposed corrections, wiki upserts, link repairs, and `MEMORY.md` outputs are validated before anything touches the live store.

## Safety, Atomicity & Rollback

- **Staging isolation:** `run_dream` snapshots the current state, copies mutable layers into a temporary staging directory, and runs `audit → consolidate → curate` there. Any validation error (invalid slug, missing citation, dangling link, over-budget `MEMORY.md`) aborts the run with the live store untouched.
- **Pre-dream snapshots:** Before committing, `.mem/snapshots/<run_id>/` captures `MEMORY.md`, `notes/`, and `wiki/`. The commit swaps directories/files atomically and writes `.mem/runs/<run_id>.json`.
- **Rollback:**

  ```bash
  uv run mem rollback <run_id>
  ```

  Restores `MEMORY.md`, `notes/`, and `wiki/` to their exact pre-dream state (including removing files created by that dream) and marks the run report `rolled_back`.
- **Concurrency & integrity:** A `.mem/.dream.lock` lockfile serializes dream/rollback operations, atomic `os.replace` writes prevent torn files, and SHA-256 hash chains protect transcript ground truth.

## Development & Validation

Runtime code under `src/mem/` imports only the Python standard library (enforced by an AST test). `pytest` and `ruff` are dev-only dependencies.

```bash
# Lint
uv run ruff check src tests

# Focused web dashboard tests
uv run pytest tests/unit/test_web.py -q

# Full unit + E2E test suite
uv run pytest -q

# Ralph per-story gate (lint + unit tests)
scripts/ralph/validate.sh US-014

# Ralph aggregate gate (lint, full pytest, CLI demo run, status check)
scripts/ralph/final-validation.sh
```

All tests and demos run offline using `ScriptedDreamer` and mocked HTTP/subprocess calls; no API keys or external services are needed.

## References

- Anthropic Research: [*The components of agent memory*](https://www.anthropic.com/research/components-of-agent-memory)
- Architecture & story specification: `tasks/prd-agent-memory.md`
