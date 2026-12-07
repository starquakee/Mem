#!/usr/bin/env bash
# Ralph repository preflight & harness-agnostic runner.
#
# Modes:
#   1. Native Subagent Mode (inside an agent session):
#        The current agent orchestrates fresh coder/reviewer subagents directly,
#        using the shared prompts in scripts/ralph/prompts/. Only needs:
#          scripts/ralph/ralph.sh --dry-run
#
#   2. Stateless Dual-Role Headless Mode (recommended for long unattended runs):
#        Configure scripts/ralph/llm.sh once (<role> <prompt-file>), then run:
#          scripts/ralph/ralph.sh 20
#        A Python state machine drives Coder -> validate.sh -> Reviewer -> R1..Rn
#        fixer -> squash -> prd.json -> push with ZERO LLM context accumulation.
#
#   3. Legacy Single-Turn Headless Mode (fallback):
#          scripts/ralph/ralph.sh --agent-command scripts/ralph/adapter.sh 10

set -euo pipefail

AGENT_COMMAND="${RALPH_AGENT_COMMAND:-}"
LLM_COMMAND="${RALPH_LLM_COMMAND:-}"
EXPLICIT_LLM=0
[[ -n "$LLM_COMMAND" ]] && EXPLICIT_LLM=1
MAX_ITEMS=10
DRY_RUN=0
EXTRA_ARGS=()

usage() {
  cat <<'EOF'
Usage: scripts/ralph/ralph.sh [--dry-run] [options] [max_stories]

Options:
  --llm-command PATH       Single-turn LLM adapter (<role> <prompt-file>);
                           defaults to scripts/ralph/llm.sh when present
  --max-review-rounds N       Max fixer rounds per story (default: 3)
  --max-consecutive-blocks N  Stop after N consecutive quarantined stories (default: 2)
  --turn-timeout SECONDS      Per-LLM-turn timeout (default: 1800)
  --validation-timeout SEC    Per-validation-command timeout (default: 600)
  --on-block MODE             quarantine (default: save WIP branch & continue) | stop
  --allow-dirty            Allow starting with a dirty worktree (risky)
  --allow-partial          Exit 0 if at least one story landed even when stories remain unfinished
  --no-push                Skip git push after commits (for local-only repos without a remote)
  --agent-command PATH     Legacy single-turn adapter (no independent reviewer)
  --dry-run                Validate repository Ralph files without launching
  -h, --help               Show this help

Inside an agent session, prefer Native Subagent Mode for supervised batches.
For overnight/unattended runs, configure scripts/ralph/llm.sh and use Mode 2.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --llm-command)
      [[ $# -ge 2 ]] || { echo "Error: $1 requires a value" >&2; exit 2; }
      LLM_COMMAND="$2"
      EXPLICIT_LLM=1
      shift 2
      ;;
    --llm-command=*)
      LLM_COMMAND="${1#*=}"
      EXPLICIT_LLM=1
      shift
      ;;
    --agent-command)
      [[ $# -ge 2 ]] || { echo "Error: $1 requires a value" >&2; exit 2; }
      AGENT_COMMAND="$2"
      shift 2
      ;;
    --agent-command=*)
      AGENT_COMMAND="${1#*=}"
      shift
      ;;
    --max-review-rounds|--max-consecutive-blocks|--turn-timeout|--validation-timeout|--on-block)
      [[ $# -ge 2 ]] || { echo "Error: $1 requires a value" >&2; exit 2; }
      EXTRA_ARGS+=("$1" "$2")
      shift 2
      ;;
    --max-review-rounds=*|--max-consecutive-blocks=*|--turn-timeout=*|--validation-timeout=*|--on-block=*)
      EXTRA_ARGS+=("$1")
      shift
      ;;
    --allow-dirty|--allow-partial|--no-push)
      EXTRA_ARGS+=("$1")
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --agent|--tool|--unsafe)
      echo "Error: legacy flag '$1' was removed to keep Ralph harness-agnostic." >&2
      echo "Configure scripts/ralph/llm.sh (dual-role) or pass --agent-command PATH (single-turn)." >&2
      exit 2
      ;;
    --agent=*|--tool=*)
      echo "Error: legacy flag '${1%%=*}' was removed to keep Ralph harness-agnostic." >&2
      echo "Configure scripts/ralph/llm.sh (dual-role) or pass --agent-command PATH (single-turn)." >&2
      exit 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      if [[ "$1" =~ ^[0-9]+$ ]]; then
        MAX_ITEMS="$1"
      else
        echo "Error: unknown argument '$1'" >&2
        usage >&2
        exit 2
      fi
      shift
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/../.." && pwd)"
PRD_FILE="$REPO_ROOT/prd.json"
PROGRESS_FILE="$REPO_ROOT/progress.txt"
ARCHIVE_DIR="$REPO_ROOT/archive"
LAST_BRANCH_FILE="$SCRIPT_DIR/.last-branch"
PROMPT_FILE="$SCRIPT_DIR/AGENTS.md"
FINAL_VALIDATION_SCRIPT="$SCRIPT_DIR/final-validation.sh"
VALIDATE_SCRIPT="$SCRIPT_DIR/validate.sh"
ORCHESTRATOR="$SCRIPT_DIR/orchestrate.py"
DEFAULT_LLM="$SCRIPT_DIR/llm.sh"

if [[ -n "$LLM_COMMAND" && -n "$AGENT_COMMAND" ]]; then
  echo "Error: --llm-command (dual-role) and --agent-command (legacy single-turn) are mutually exclusive." >&2
  exit 2
fi

UNCONFIGURED_DEFAULT_LLM=0
if [[ -z "$LLM_COMMAND" && -z "$AGENT_COMMAND" && -f "$DEFAULT_LLM" ]]; then
  if grep -q "llm.sh has not been configured" "$DEFAULT_LLM"; then
    UNCONFIGURED_DEFAULT_LLM=1
  else
    LLM_COMMAND="$DEFAULT_LLM"
  fi
fi

validate_executable_configured() {
  local path="$1" marker="$2" label="$3"
  [[ -f "$path" ]] || { echo "Error: missing $label ($path)" >&2; exit 1; }
  [[ -x "$path" ]] || { echo "Error: $label is not executable: $path" >&2; exit 1; }
  if grep -q "$marker" "$path"; then
    echo "Error: $label ($path) still contains the unconfigured placeholder." >&2
    exit 1
  fi
}

validate_final_validation() {
  validate_executable_configured \
    "$FINAL_VALIDATION_SCRIPT" \
    "final validation has not been configured" \
    "final-validation.sh (replace placeholder with the PRD's aggregate validation)"
}

validate_prd() {
  [[ -f "$PRD_FILE" ]] || { echo "Error: missing $PRD_FILE" >&2; exit 1; }
  local prd_error="Error: prd.json must be valid JSON with a non-empty branchName and a non-empty userStories array (each story needs a unique id, numeric priority, and boolean passes)."
  if command -v jq >/dev/null 2>&1; then
    jq -e '
      (.branchName | type == "string" and (gsub("^\\s+|\\s+$"; "") | length) > 0) and
      (.userStories | type == "array" and length > 0) and
      (all(.userStories[]; (.id | type == "string" and (gsub("^\\s+|\\s+$"; "") | length) > 0) and (.priority | type == "number") and (.passes | type == "boolean"))) and
      (([.userStories[].id] | unique | length) == (.userStories | length))
    ' "$PRD_FILE" >/dev/null 2>&1 || { echo "$prd_error" >&2; exit 1; }
  elif command -v node >/dev/null 2>&1; then
    node -e "
      const fs=require('fs');
      try {
        const d=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));
        const s=d.userStories;
        const ok=typeof d.branchName==='string' && d.branchName.trim().length>0 && Array.isArray(s) && s.length>0 &&
          s.every(x=>x && typeof x.id==='string' && x.id.trim().length>0 && typeof x.priority==='number' && typeof x.passes==='boolean') &&
          new Set(s.map(x=>x.id)).size===s.length;
        process.exit(ok?0:1);
      } catch { process.exit(1); }
    " "$PRD_FILE" || { echo "$prd_error" >&2; exit 1; }
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c "
import json, sys
try:
    d = json.load(open(sys.argv[1]))
    b = d.get('branchName')
    s = d.get('userStories')
    ok = isinstance(b, str) and bool(b.strip()) and isinstance(s, list) and len(s) > 0
    if ok:
        ok = all(isinstance(x, dict) and isinstance(x.get('id'), str) and bool(x['id'].strip()) and isinstance(x.get('priority'), (int, float)) and not isinstance(x.get('priority'), bool) and type(x.get('passes')) is bool for x in s)
        ok = ok and len({x['id'] for x in s}) == len(s)
    sys.exit(0 if ok else 1)
except Exception:
    sys.exit(1)
" "$PRD_FILE" || { echo "$prd_error" >&2; exit 1; }
  else
    echo "Error: jq, node, or python3 is required to read prd.json" >&2
    exit 1
  fi
}

all_stories_have_validation_commands() {
  if command -v jq >/dev/null 2>&1; then
    jq -e 'all(.userStories[]; (.validationCommands | type == "array" and length > 0))' "$PRD_FILE" >/dev/null 2>&1
  elif command -v node >/dev/null 2>&1; then
    node -e "const fs=require('fs'); try { const d=JSON.parse(fs.readFileSync(process.argv[1],'utf8')); const s=d.userStories||[]; process.exit(s.length>0 && s.every(x=>Array.isArray(x.validationCommands) && x.validationCommands.length>0) ? 0 : 1); } catch { process.exit(1); }" "$PRD_FILE"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c "import json,sys; d=json.load(open(sys.argv[1])); s=d.get('userStories') or []; sys.exit(0 if s and all(s.get('validationCommands') for s in s) else 1)" "$PRD_FILE" 2>/dev/null
  else
    return 1
  fi
}

validate_prompts() {
  for role in coder reviewer fixer; do
    [[ -f "$SCRIPT_DIR/prompts/$role.md" ]] || { echo "Error: missing $SCRIPT_DIR/prompts/$role.md" >&2; exit 1; }
  done
}

validate_dual_role() {
  command -v python3 >/dev/null 2>&1 || { echo "Error: python3 is required for stateless dual-role mode." >&2; exit 1; }
  [[ -f "$ORCHESTRATOR" ]] || { echo "Error: missing $ORCHESTRATOR" >&2; exit 1; }
  validate_executable_configured "$LLM_COMMAND" "llm.sh has not been configured" "llm.sh"
  validate_prompts
  if [[ -f "$VALIDATE_SCRIPT" ]]; then
    validate_executable_configured "$VALIDATE_SCRIPT" "per-story validation has not been configured" "validate.sh"
  elif ! all_stories_have_validation_commands; then
    echo "Error: scripts/ralph/validate.sh is absent; EVERY story in prd.json must define validationCommands." >&2
    exit 1
  fi
}

cd "$REPO_ROOT"

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "Ralph dry run"
  echo "  repo root: $REPO_ROOT"
  echo "  prd file: $PRD_FILE"
  echo "  progress file: $PROGRESS_FILE"
  echo "  archive dir: $ARCHIVE_DIR"
  if [[ -n "$LLM_COMMAND" ]]; then
    echo "  mode: Stateless Dual-Role Headless (or Native Subagent preflight)"
    echo "  llm adapter: $LLM_COMMAND"
  elif [[ -n "$AGENT_COMMAND" ]]; then
    echo "  mode: Legacy Single-Turn Headless"
    echo "  adapter: $AGENT_COMMAND"
  else
    echo "  mode: Native Subagent (in-session)"
    [[ "$UNCONFIGURED_DEFAULT_LLM" -eq 0 ]] || echo "  note: scripts/ralph/llm.sh is unconfigured (only needed for headless runs)"
  fi

  validate_prd
  [[ -f "$PROGRESS_FILE" ]] || { echo "Error: missing $PROGRESS_FILE" >&2; exit 1; }
  [[ -d "$ARCHIVE_DIR" ]] || { echo "Error: missing $ARCHIVE_DIR" >&2; exit 1; }
  [[ -f "$PROMPT_FILE" ]] || { echo "Error: missing $PROMPT_FILE" >&2; exit 1; }
  validate_final_validation
  if [[ -n "$LLM_COMMAND" ]]; then
    validate_dual_role
  elif [[ -n "$AGENT_COMMAND" ]]; then
    command -v "$AGENT_COMMAND" >/dev/null 2>&1 || { echo "Error: adapter '$AGENT_COMMAND' not found or not executable." >&2; exit 1; }
  else
    validate_prompts
  fi

  echo "Dry run OK"
  exit 0
fi

# --- Mode 2: Stateless Dual-Role Orchestrator ---
if [[ -n "$LLM_COMMAND" && -z "$AGENT_COMMAND" ]]; then
  validate_prd
  validate_final_validation
  validate_dual_role
  # Bash 3.2 (macOS default) treats an empty array as unbound under `set -u`.
  if [[ "${#EXTRA_ARGS[@]}" -gt 0 ]]; then
    exec python3 "$ORCHESTRATOR" \
      --repo-root "$REPO_ROOT" \
      --llm-command "$LLM_COMMAND" \
      --stories "$MAX_ITEMS" \
      "${EXTRA_ARGS[@]}"
  else
    exec python3 "$ORCHESTRATOR" \
      --repo-root "$REPO_ROOT" \
      --llm-command "$LLM_COMMAND" \
      --stories "$MAX_ITEMS"
  fi
fi

# --- Mode 3: Legacy Single-Turn Headless Loop ---
[[ -n "$AGENT_COMMAND" ]] || {
  if [[ "$UNCONFIGURED_DEFAULT_LLM" -eq 1 ]]; then
    echo "Error: scripts/ralph/llm.sh exists but has not been configured yet." >&2
    echo "Edit scripts/ralph/llm.sh and scripts/ralph/validate.sh for unattended runs, or use Native Subagent Mode inside an agent session." >&2
  else
    echo "Error: no LLM backend configured." >&2
    echo "Recommended: edit scripts/ralph/llm.sh once, then run 'scripts/ralph/ralph.sh 10'." >&2
    echo "Inside an agent session, you can also use Native Subagent Mode." >&2
  fi
  exit 1
}
command -v "$AGENT_COMMAND" >/dev/null 2>&1 || { echo "Error: adapter '$AGENT_COMMAND' not found or not executable." >&2; exit 1; }
validate_prd
validate_final_validation

if command -v jq >/dev/null 2>&1; then
  CURRENT_BRANCH="$(jq -r '.branchName // empty' "$PRD_FILE" 2>/dev/null || true)"
elif command -v node >/dev/null 2>&1; then
  CURRENT_BRANCH="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).branchName||"")' "$PRD_FILE" 2>/dev/null || true)"
else
  CURRENT_BRANCH="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("branchName",""))' "$PRD_FILE" 2>/dev/null || true)"
fi
if [[ -f "$LAST_BRANCH_FILE" ]]; then
  LAST_BRANCH="$(cat "$LAST_BRANCH_FILE" 2>/dev/null || true)"
  if [[ -n "$CURRENT_BRANCH" && -n "$LAST_BRANCH" && "$CURRENT_BRANCH" != "$LAST_BRANCH" ]]; then
    echo "Warning: prd.json branchName ($CURRENT_BRANCH) differs from the last run ($LAST_BRANCH). Archive before replacing prd.json." >&2
  fi
fi
[[ -z "$CURRENT_BRANCH" ]] || echo "$CURRENT_BRANCH" > "$LAST_BRANCH_FILE"

state_fingerprint() {
  local head prd_sum progress_sum
  head="$(git rev-parse HEAD 2>/dev/null || echo no-git)"
  prd_sum="$(cksum < "$PRD_FILE" 2>/dev/null || echo missing)"
  progress_sum="$(cksum < "$PROGRESS_FILE" 2>/dev/null || echo missing)"
  printf '%s|%s|%s\n' "$head" "$prd_sum" "$progress_sum"
}

all_stories_pass() {
  if command -v jq >/dev/null 2>&1; then
    jq -e '(.userStories | length) > 0 and all(.userStories[]; .passes == true)' "$PRD_FILE" >/dev/null 2>&1
  elif command -v node >/dev/null 2>&1; then
    node -e "const fs=require('fs'); try { const d=JSON.parse(fs.readFileSync(process.argv[1],'utf8')); const s=d.userStories||[]; process.exit(s.length>0 && s.every(x=>x.passes===true) ? 0 : 1); } catch { process.exit(1); }" "$PRD_FILE"
  else
    python3 -c "import json,sys; d=json.load(open(sys.argv[1])); s=d.get('userStories') or []; sys.exit(0 if s and all(x.get('passes') is True for x in s) else 1)" "$PRD_FILE" 2>/dev/null
  fi
}

NO_PROGRESS_COUNT=0
for i in $(seq 1 "$MAX_ITEMS"); do
  echo ""
  echo "==============================================================="
  echo "  Ralph Single-Turn Iteration $i of $MAX_ITEMS"
  echo "==============================================================="
  BEFORE_STATE="$(state_fingerprint)"
  LOG_FILE="$(mktemp "${TMPDIR:-/tmp}/ralph-output.XXXXXX")"
  set +e
  RALPH_REPO_ROOT="$REPO_ROOT" RALPH_PROMPT_FILE="$PROMPT_FILE" RALPH_ITERATION="$i" RALPH_MAX_ITERATIONS="$MAX_ITEMS" \
    "$AGENT_COMMAND" "$PROMPT_FILE" 2>&1 | tee "$LOG_FILE"
  AGENT_STATUS=${PIPESTATUS[0]}
  set -e
  OUTPUT="$(<"$LOG_FILE")"
  rm -f "$LOG_FILE"
  [[ "$AGENT_STATUS" -eq 0 ]] || { echo "Error: adapter exited with status $AGENT_STATUS." >&2; exit "$AGENT_STATUS"; }

  if printf '%s\n' "$OUTPUT" | grep -qE '^[[:space:]]*<promise>COMPLETE</promise>[[:space:]]*$'; then
    if all_stories_pass; then
      if "$FINAL_VALIDATION_SCRIPT"; then
        echo "Ralph completed all tasks and final aggregate validation passed!"
        exit 0
      fi
      printf '\n## %s - Final validation failed\n- Repair in the next iteration.\n---\n' "$(date -u '+%Y-%m-%d %H:%M:%S UTC')" >> "$PROGRESS_FILE"
    fi
  fi

  AFTER_STATE="$(state_fingerprint)"
  if [[ "$BEFORE_STATE" == "$AFTER_STATE" ]]; then
    NO_PROGRESS_COUNT=$((NO_PROGRESS_COUNT + 1))
    if [[ "$NO_PROGRESS_COUNT" -ge 2 ]]; then
      echo "Error: stopping after two consecutive no-progress iterations." >&2
      exit 1
    fi
  else
    NO_PROGRESS_COUNT=0
  fi
  sleep 2
done

echo "Reached max iterations ($MAX_ITEMS)."
exit 1
