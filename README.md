# Mem — Give your coding agent a memory that sleeps on it

Coding agents like **Kimi Code**, **Codex**, and **Claude Code** wake up with amnesia every new session. Give them a plain notes file and two things go wrong over time: they hoard noise until nothing useful stands out, or they write down one wrong conclusion and blindly trust it in every future session.

**Mem** is a local memory layer based on Anthropic's [*The components of agent memory*](https://www.anthropic.com/research/components-of-agent-memory). Your agent jots quick notes while working; between sessions, **Mem "dreams"** — replaying the raw logs to catch wrong memories, organizing scattered notes into a linked Wiki, and distilling the most important rules into a tiny `MEMORY.md` cheat sheet loaded at the start of every session.

## Why use it?

- **Stop repeating yourself:** Repo conventions, your preferences, and past pitfalls carry over across sessions and branches.
- **Catches its own wrong memories:** Instead of trusting notes blindly, Dreaming cross-checks them against what actually happened in the terminal/chat logs and fixes contradictions.
- **Stays sharp as it grows:** `MEMORY.md` has a hard cap (**200 lines / 25 KB**, never silently cut off). Core rules stay on top; everything else is demoted to linked Wiki pages with citations, so your agent never drowns in a 10,000-word `AGENTS.md`.
- **Local, plain files, zero lock-in:** Just Markdown and JSONL in `.mem/`. No vector DB or cloud service required, and every Dreaming run can be undone with one command.

## Does it actually work?

Mem ships with offline reproductions of Anthropic's memory evaluations (`mem demo --scenario all`, runs in seconds without API keys). Here are the actual results from this repo's test suite:

### 1. Cross-session learning: 25% → 100% accuracy

40 database QA questions per session across independent, amnesiac sessions, with **320 distracting noise notes** mixed in (327 notes total):

| Setup | Accuracy | How it answered | `MEMORY.md` size |
| --- | --- | --- | --- |
| No memory (stateless) | **25.0%** (10/40) | Parametric guessing only | — |
| Session 1 (online notes + search) | **85.0%** (34/40) | BM25 search over raw notes | — |
| Sessions 2 & 3 (after Dreaming) | **100.0%** (40/40) | **30/40 directly from `MEMORY.md`** (no search needed) | **34 / 200 lines** (3.4 KB) |

Even after 3 rounds of Dreaming over hundreds of notes, the injected cheat sheet stayed at **34 lines (~1,142 tokens)**, with 0 broken links.

### 2. Self-correction: escaping the wrong-memory loop

Reproduces Anthropic's Pokémon Red *Mt. Moon* failure, where Claude mis-recorded a landmark and got trapped:

1. **Before Dreaming:** The agent writes `"PokeCenter is on the east side of Mt. Moon"` (wrong), walks east, falls down a one-way ledge **3 times**, and gives up.
2. **Run `mem dream`:** Mem compares the note against the raw movement log (`mt-moon-1:evt_000006`), spots the contradiction, and rewrites it to `"west side"` with a verified citation.
3. **Next session:** `MEMORY.md` surfaces `- [[mt-moon]] — PokeCenter is on the west side of Mt. Moon`. The agent takes the correct route immediately.

### 3. In everyday coding

> **Monday:** You tell your agent *"Always run DB migrations before rolling restart."* It saves a note.
> **Tuesday:** It mis-remembers a flag, hits an error, and fixes it. That night `mem dream` checks the terminal log and updates the note with the working command.
> **Next month:** Hundreds of notes later, your agent still starts every session with a 30-line `MEMORY.md` containing your team's hard-won rules — and knows exactly which Wiki page to open for details.

## Quickstart

Requires Python 3.11+ and [`uv`](https://docs.astral.sh/uv/).

```bash
# Install the `mem` command (editable install from this repo)
uv tool install --editable .

# Try the benchmarks above offline (no API key needed)
mem --root /tmp/mem-demo init
mem --root /tmp/mem-demo demo --scenario all
mem --root /tmp/mem-demo serve --port 8765   # open http://127.0.0.1:8765 to explore

# Use it in your own project
cd /path/to/your/project
mem init
mem note add --session s1 --body "Run DB migrations before rolling restart." --tags deploy
mem dream --provider kimi                    # or: --provider claude | openai | scripted
mem rollback <run_id>                        # undo any dream you don't like
```

## Connect to your agent or harness

### Kimi Code, Codex & Claude Code

Run `mem init` in your repo, then drop this into `AGENTS.md` (or `CLAUDE.md`):

```markdown
## Long-term Memory (.mem/)
- Read `.mem/MEMORY.md` at session start for core rules and topic links.
- Run `mem search "<query>" --json` before guessing past decisions or repo conventions.
- Save durable rules, verified facts, and pitfalls with:
  `mem note add --session <task-id> --body "..." --tags <topic>`
- Don't record transient state (line numbers, temporary output).
```

Whenever a milestone wraps up (or on a nightly cron), let Mem clean up the notes:

```bash
mem dream --provider kimi      # Kimi Code: uses your local `kimi` login
mem dream --provider claude    # Claude Code: uses your local `claude` login

# Codex / any OpenAI-compatible API:
export OPENAI_API_KEY="sk-..."
export MEM_LLM_MODEL="gpt-4o-mini"
mem dream --provider openai
```

### Your own harness (3 hooks)

Mem is harness-agnostic — wire up three calls via CLI (`--json`) or Python:

| When | What to call |
| --- | --- |
| **Session start** | `mem context --json` → prepend `MEMORY.md` to your system prompt |
| **During the loop** | `mem log ...` to keep raw ground truth, `mem search "..." --json` to retrieve, `mem note add ...` to capture |
| **Idle / session end** | `mem dream --provider openai --json` to correct, consolidate, and prune |

```python
from pathlib import Path
from mem.store import MemStore
from mem.capture import SessionCapture
from mem.search import SearchEngine
from mem.dream import run_dream
from mem.llm import create_dreamer

store = MemStore(Path(".")); store.init()
cap = SessionCapture(store)

bundle = cap.session_start()                          # {"memory_md", "prompt", "budget", "warnings"}
cap.record_event("s1", "user", "message", user_msg)   # keep ground truth for later self-correction
hits = SearchEngine(store).query(user_msg)            # hybrid BM25 + Wiki links
cap.record_note("Migrations before restart.", session_id="s1", tags=["deploy"])

run_dream(store, create_dreamer("openai"))            # safe, atomic, auto-snapshotted
```

## Development

```bash
uv run pytest -q                 # 896 unit + E2E tests (fully offline)
uv run ruff check src tests
```

Architecture details and invariants: [`tasks/prd-agent-memory.md`](tasks/prd-agent-memory.md).
