#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/../.." && pwd)"
cd "$REPO_ROOT"

echo "[final] 1/5 ruff lint"
uv run ruff check src tests

echo "[final] 2/5 full pytest suite (unit + e2e)"
uv run pytest -q

echo "[final] 3/5 real CLI demo run (mt-moon + continual-learning)"
DEMO_DIR="$(mktemp -d)"
trap 'rm -rf "$DEMO_DIR"' EXIT
uv run mem --root "$DEMO_DIR" init
uv run mem --root "$DEMO_DIR" demo --scenario all

echo "[final] 4/5 CLI status JSON smoke check"
uv run mem --root "$DEMO_DIR" status --json | python3 -c 'import json,sys; d=json.load(sys.stdin); assert isinstance(d, dict) and d, "empty status"'

echo "[final] 5/5 all stories marked passing"
jq -e 'all(.userStories[]; .passes == true)' prd.json >/dev/null

echo "[final] ALL CHECKS PASSED"
