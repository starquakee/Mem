#!/usr/bin/env bash
# Single-LLM-turn adapter for the stateless Ralph orchestrator (Kimi Code CLI).

set -euo pipefail

ROLE="${1:-coder}"
PROMPT_FILE="${2:?usage: llm.sh <role> <prompt-file>}"

if [[ "$ROLE" == "reviewer" ]]; then
  exec kimi --agent-file "${RALPH_REPO_ROOT:-$PWD}/scripts/ralph/reviewer-agent.md" -p "$(cat "$PROMPT_FILE")"
fi
exec kimi -p "$(cat "$PROMPT_FILE")"
