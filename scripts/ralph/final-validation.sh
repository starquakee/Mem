#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/../.." && pwd)"
cd "$REPO_ROOT"

echo "[final] 1/6 TypeScript typecheck"
npm run typecheck

echo "[final] 2/6 Full test suite (unit + e2e + MCP + Python<->TS compatibility)"
npm test

echo "[final] 3/6 Production build"
npm run build

echo "[final] 4/6 Real CLI demo run (mt-moon + continual-learning)"
DEMO_DIR="$(mktemp -d)"
trap 'rm -rf "$DEMO_DIR"' EXIT
node dist/cli.js --root "$DEMO_DIR" init
node dist/cli.js --root "$DEMO_DIR" demo --scenario all

echo "[final] 5/6 CLI status JSON + MCP stdio smoke check"
node dist/cli.js --root "$DEMO_DIR" status --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);if(!j||typeof j!=="object")process.exit(1)})'
node --test .test-build/test/e2e/mcp.test.js

echo "[final] 6/6 All stories marked passing"
jq -e 'all(.userStories[]; .passes == true)' prd.json >/dev/null

echo "[final] ALL CHECKS PASSED"
