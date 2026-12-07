# Mem

English | [简体中文](README.zh-CN.md)

Local-first memory for coding agents such as Kimi Code, Codex, and Claude Code, based on Anthropic's [The components of agent memory](https://www.anthropic.com/research/components-of-agent-memory). The runtime is TypeScript on Node.js 22+ with zero runtime npm dependencies, and the `.mem/` v1 format stays compatible with the Python reference implementation in `python/`.

During a session, the agent appends raw transcripts and short notes to `.mem/`. Between sessions, `mem dream` checks notes against the transcripts, fixes contradictions, merges them into a linked Wiki, and keeps only the most-used rules in `MEMORY.md` (capped at 200 lines / 25 KB, never silently truncated).

## Evaluation results

Run `mem demo --scenario all` to reproduce both offline benchmarks in a few seconds with no API key.

| Benchmark | Before | After | Memory footprint |
| --- | --- | --- | --- |
| Cross-session learning (CL-Bench DB QA, 40 questions, 327 notes with 320 noise notes) | 25.0% stateless baseline; 85.0% in session 1 via note search | 100.0% (40/40) after Dreaming; 30 answers read directly from `MEMORY.md` | 34 lines, 3.4 KB (~1,142 tokens), 31 Wiki pages, 0 broken links across 3 dream rounds |
| Wrong-note correction (Pokémon Red Mt. Moon) | Note says PokeCenter is "on the east side"; agent hits a one-way ledge 3 times | Audit cites `mt-moon-1:evt_000006`, rewrites the note to "west side", and updates `[[mt-moon]]` | Session 2 loads the corrected route in `MEMORY.md` with no east-side claim |

## Quickstart (npm / npx)

Requires Node.js 22 or newer. From this repository:

```bash
npm install
npm run build
npm link        # optional: installs the `mem` command globally

# Or run without npm link:
node dist/cli.js --root /tmp/mem-demo init
node dist/cli.js --root /tmp/mem-demo demo --scenario all
node dist/cli.js --root /tmp/mem-demo serve --port 8765
```

Once published to npm, use `npx -y agent-mem <command>` in place of `mem <command>`. Open http://127.0.0.1:8765 for the read-only dashboard covering `MEMORY.md` budget, transcripts, notes, Wiki graph, and per-run dream diffs.

## MCP server (`mem mcp`)

Run `mem init` in your project first. `mem mcp` speaks newline-delimited JSON-RPC 2.0 over stdio, exposes 11 tools (`mem_context`, `mem_search`, `mem_log`, `mem_note_add`, `mem_note_list`, `mem_feedback`, `mem_wiki_read`, `mem_wiki_list`, `mem_dream`, `mem_rollback`, and `mem_status`), and serves MCP resources (`mem://memory` and `mem://wiki/<slug>`).

By default the server uses the client's working directory and the offline `scripted` dreamer. Insert `"--root", "/path/to/project"` before `"mcp"` to pin a project, or pass `--provider <kimi|claude|openai>` after `"mcp"` to set the default Dreamer backend.

### Kimi Code

Add to `~/.kimi-code/mcp.json`:

```json
{"mcpServers": {"mem": {"command": "node", "args": ["/path/to/Mem/dist/cli.js", "mcp", "--provider", "kimi"]}}}
```

After npm publishing, you can use `"command": "npx", "args": ["-y", "agent-mem", "mcp", "--provider", "kimi"]` instead.

### Codex

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.mem]
command = "node"
args = ["/path/to/Mem/dist/cli.js", "mcp", "--provider", "openai"]
```

### Claude Code

Register via the CLI:

```bash
claude mcp add mem -- node /path/to/Mem/dist/cli.js mcp --provider claude
```

Or commit a project-scoped `.mcp.json`:

```json
{"mcpServers": {"mem": {"command": "node", "args": ["/path/to/Mem/dist/cli.js", "mcp", "--provider", "claude"]}}}
```

## CLI and Dreaming

Every command accepts `--root <path>`, and non-`serve` commands accept `--json`. `mem search` excludes archived `stale` notes by default; pass `--include-stale` to include them.

```bash
mem init
mem log <session> --role user --kind message --content "..."
mem note add --session <session> --body "..." --tags <topic>
mem search "<query>"                  # add --include-stale to include archived notes
mem context
mem status
```

Run an offline Dreaming pass after a milestone or on a schedule. Each run snapshots the store first; restore it with `mem rollback <run_id>`.

```bash
mem dream --provider kimi      # uses your local `kimi` login
mem dream --provider claude    # uses your local `claude` login
export OPENAI_API_KEY="sk-..." MEM_LLM_MODEL="gpt-4o-mini"
mem dream --provider openai    # any OpenAI-compatible API (OPENAI_BASE_URL optional)
mem dream                      # deterministic scripted dreamer (offline default)
```

## Development and Python reference

```bash
npm run typecheck
npm test
```

`python/` holds the legacy Python 3.11+ reference implementation (`uv run --project python pytest -q`). Cross-language E2E tests verify that Python-written stores (transcripts, notes, Wiki, dream reports) load and dream in TypeScript, and TypeScript-written stores pass Python `verify_chain`.

Format and architecture details: [tasks/prd-agent-memory.md](tasks/prd-agent-memory.md) and [tasks/prd-typescript-rewrite.md](tasks/prd-typescript-rewrite.md).
