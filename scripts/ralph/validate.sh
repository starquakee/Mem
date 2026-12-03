#!/usr/bin/env bash
# Fast per-story deterministic validation gate: TypeScript typecheck + unit suite.

set -euo pipefail

STORY_ID="${1:-unknown}"
echo "[validate] story=${STORY_ID}: typecheck"
npm run typecheck
echo "[validate] story=${STORY_ID}: unit tests"
npm run test:unit
