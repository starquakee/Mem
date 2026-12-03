#!/usr/bin/env bash
# Fast per-story deterministic validation gate: lint + unit suite.

set -euo pipefail

STORY_ID="${1:-unknown}"
echo "[validate] story=${STORY_ID}: ruff check"
uv run ruff check src tests
echo "[validate] story=${STORY_ID}: unit tests"
uv run pytest tests/unit -q
