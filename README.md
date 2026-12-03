# Mem

English | [简体中文](README.zh-CN.md)

A local memory tool for coding agents such as Kimi Code, Codex, and Claude Code, based on Anthropic's [The components of agent memory](https://www.anthropic.com/research/components-of-agent-memory).

Every new session starts from scratch. If an agent just appends notes to a Markdown file, two problems show up over time: transient details pile up and bury useful lessons, and a single wrong conclusion stays on disk and misleads every future session.

While working, the agent writes raw logs and short notes to `.mem/`. Between sessions, `mem dream` checks those notes against the logs, fixes contradictions, merges them into a linked Wiki, and keeps only the most-used rules in `MEMORY.md` (capped at 200 lines / 25 KB). New sessions load `MEMORY.md` first and follow Wiki links when they need detail.

## Evaluation results

The repo includes two offline benchmarks that need no API key. Run `mem demo --scenario all` to reproduce them in a few seconds.

### 1. Cross-session learning (CL-Bench database QA reproduction)

Three independent sessions, 40 database questions per session, with 320 unrelated telemetry notes mixed in (327 notes total):

| Stage | Accuracy | Answer source | `MEMORY.md` usage |
| --- | --- | --- | --- |
| Stateless baseline | 25.0% (10/40) | Parametric knowledge only | None |
| Session 1 (online notes + search) | 85.0% (34/40) | 24 answers from note search | Not generated yet |
| Sessions 2 & 3 (after Dreaming) | 100.0% (40/40) | 30 answers directly from `MEMORY.md`, no search needed | 34 lines, 3.4 KB (~1,142 tokens) |

After 3 rounds of Dreaming, `MEMORY.md` stayed at 34 lines across 31 Wiki pages with 0 broken links.

### 2. Wrong-note correction (Pokémon Red Mt. Moon reproduction)

In session 1, the agent mis-records the PokéCenter near Mt. Moon as being "on the east side", walks east, and falls off a one-way ledge 3 times in a loop.

After one `mem dream` run, Mem compares the note with the session's movement log (`mt-moon-1:evt_000006`), catches the contradiction, rewrites the note to "west side" with a citation, and updates the `[[mt-moon]]` Wiki page. Session 2 starts with the corrected west-side route in `MEMORY.md` and no east-side claim.

### 3. Everyday coding use

Tell your agent once to run database migrations before a rolling restart. If it later gets a deploy flag wrong, hits an error, and fixes it, `mem dream` updates the saved note against the terminal log. Hundreds of notes later, `MEMORY.md` still stays at a few dozen lines.

## Quickstart

Requires Python 3.11+ and [uv](https://docs.astral.sh/uv/).

```bash
# From this repo, install the `mem` command
uv tool install --editable .

# Run both benchmarks and start the local dashboard
mem --root /tmp/mem-demo init
mem --root /tmp/mem-demo demo --scenario all
mem --root /tmp/mem-demo serve --port 8765
```

Open http://127.0.0.1:8765 to inspect layer counts, `MEMORY.md` budget usage, the Wiki graph, raw transcripts, and line-level diffs for each dream run.

## Use with Kimi Code, Codex, and Claude Code

Run `mem init` in your project, then paste this block into `AGENTS.md` (or `CLAUDE.md` for Claude Code):

```markdown
## Long-term memory (.mem/)
- Read `.mem/MEMORY.md` at session start for core rules and topic links.
- Run `mem search "<query>" --json` before guessing repo conventions or past decisions.
- Save confirmed rules, facts, and pitfalls with:
  `mem note add --session <task-id> --body "..." --tags <topic>`
- Do not record transient state such as line numbers or temporary errors.
```

After a milestone (or on a nightly cron), run one offline Dreaming pass:

```bash
# Kimi Code: uses your local `kimi` login
mem dream --provider kimi

# Claude Code: uses your local `claude` login
mem dream --provider claude

# Codex or any OpenAI-compatible API:
export OPENAI_API_KEY="sk-..."
export MEM_LLM_MODEL="gpt-4o-mini"
mem dream --provider openai
```

Each run takes a snapshot before writing. Run `mem rollback <run_id>` to restore the pre-dream state.

## Development

```bash
uv run pytest -q
uv run ruff check src tests
```

Directory layout, storage formats, and validation rules: [tasks/prd-agent-memory.md](tasks/prd-agent-memory.md).
