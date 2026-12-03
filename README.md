# Mem — Agent Memory & Offline Dreaming

Local-first memory for AI coding agents, inspired by Anthropic's [*The components of agent memory*](https://www.anthropic.com/research/components-of-agent-memory).

Agents take lightweight notes while working; **Mem "dreams" between sessions** to check those notes against raw logs, fix wrong conclusions, weave fragments into a linked Wiki, and keep the session-start `MEMORY.md` small (hard limit: **200 lines / 25 KB**, never silently truncated). Zero runtime dependencies — everything is plain Markdown and JSONL in `.mem/`.

## Quickstart

Requires Python 3.11+ and [`uv`](https://docs.astral.sh/uv/).

```bash
# Optional: put `mem` on your PATH (editable install keeps the dashboard working)
uv tool install --editable .

# 1. Initialize memory in any project
cd /path/to/your/project
mem init                      # or: uv run mem init (inside this repo)

# 2. Record raw logs and salient notes
mem log s1 --role user --kind message --content "PostgreSQL NULL checks must use IS NULL."
mem note add --session s1 --body "Use IS NULL / IS NOT NULL in WHERE clauses." \
  --tags database --source s1:evt_000001

# 3. Search, inspect session-start context, and check status
mem search "postgres null"
mem context
mem status

# 4. Dream between sessions (audit -> consolidate -> curate)
mem dream --provider kimi     # or: --provider openai | claude | scripted (offline default)

# 5. Inspect visually / undo a dream
mem serve --port 8765         # open http://127.0.0.1:8765
mem rollback <run_id>
```

Want to see it end-to-end first? Run the built-in reproductions of Anthropic's experiments (Pokémon Mt. Moon wrong-note correction + multi-session continual learning, no API key needed):

```bash
mem --root /tmp/mem-demo init
mem --root /tmp/mem-demo demo --scenario all
mem --root /tmp/mem-demo serve --port 8765
```

## Connect to Mainstream Harnesses

### Kimi Code & Codex (`AGENTS.md`)

Both agents auto-read `AGENTS.md`. Initialize `.mem/` in your repo (`mem init`), then paste this into `AGENTS.md`:

```markdown
## Long-term Memory (.mem/)
- At session start, read `.mem/MEMORY.md` for core rules and topic links.
- Before guessing past decisions or project conventions, search memory:
  `mem search "<query>" --json` (or `uv run --project /path/to/Mem mem --root . search "<query>" --json`)
- When you learn a durable rule, verified fact, or pitfall, save it:
  `mem note add --session <task-id> --body "..." --tags <topic>`
- Skip transient state (line numbers, temporary command output).
```

At the end of a milestone (or on a cron job), run Dreaming to clean up and verify what the agent wrote:

```bash
mem dream --provider kimi     # reuses your local `kimi` CLI
# Codex / OpenAI users:
export OPENAI_API_KEY="sk-..."
export MEM_LLM_MODEL="gpt-4o-mini"
mem dream --provider openai
```

### Claude Code (`CLAUDE.md`)

Add the same instruction block to `CLAUDE.md` (or `AGENTS.md`), then run:

```bash
mem dream --provider claude   # reuses your local `claude` CLI
```

### Custom Python Harness

Hook Mem into three places: session start, the agent loop, and idle time.

```python
from pathlib import Path
from mem.store import MemStore
from mem.capture import SessionCapture
from mem.search import SearchEngine
from mem.dream import run_dream
from mem.llm import create_dreamer

store = MemStore(Path("/path/to/project"))
store.init()
cap = SessionCapture(store)

# 1. Session start: inject bounded MEMORY.md + lightweight usage prompt
bundle = cap.session_start(profile="minimal")  # "guided" adds read-and-verify scaffolding
system_prompt = BASE_PROMPT + "\n\n" + bundle["prompt"] + "\n\n" + bundle["memory_md"]

# 2. During the loop: log ground truth (needed for later correction), retrieve, take notes
cap.record_event("s1", "user", "message", user_msg)
hits = SearchEngine(store).query(user_msg, max_tokens=800)
context = "\n".join(f"[{h.doc_id}] {h.snippet}" for h in hits)
cap.record_note("Always run migrations before deploy.", session_id="s1",
                source_events=["s1:evt_000001"], tags=["deploy"])

# 3. Idle / end of session: consolidate, correct mistakes, and fit the budget
run = run_dream(store, create_dreamer("openai"))  # "kimi" | "claude" | "scripted"
```

### Any Other Language (CLI + JSON)

All read/dream commands emit `--json` for easy subprocess integration:

| Hook | Command |
| --- | --- |
| Session start | `mem --root . context --json` |
| Retrieve | `mem --root . search "<query>" --json --max-tokens 800` |
| Log ground truth | `mem --root . log <sid> --role assistant --kind message --content "..."` |
| Save note | `mem --root . note add --session <sid> --body "..." --tags a,b` |
| Dream (idle) | `mem --root . dream --provider openai --json` |

For OpenAI-compatible gateways (Ollama, vLLM, proxies), also set `OPENAI_BASE_URL` (e.g. `http://127.0.0.1:11434/v1`).

## How It Works

1. **Transcripts** (`transcripts/*.jsonl`): append-only ground truth with hash-chain integrity.
2. **Memory Notes** (`notes/*.md`): lightweight in-session observations (`unverified` / `verified` / `stale`).
3. **Wiki** (`wiki/*.md`): linked topic pages built offline, with provenance citations and a bloat guard.
4. **Injected Context** (`MEMORY.md`): high-signal rules + `[[wiki-links]]` loaded at session start.

Every `mem dream` runs in an isolated staging copy after taking a snapshot. Validation failures leave your live store untouched; `mem rollback <run_id>` restores the pre-dream state.

## Development

```bash
uv run pytest -q                 # full unit + E2E suite (offline, no API keys needed)
uv run ruff check src tests      # lint
```

Detailed architecture and invariants live in [`tasks/prd-agent-memory.md`](tasks/prd-agent-memory.md).
