# Ralph Worker Instructions — Mem Production Hardening

You are an autonomous coding worker in this repository. You execute exactly one story per fresh context.

## Execution Mode

- **Orchestrated mode (Native Subagent Mode):** A story ID is assigned in your prompt. Implement ONLY that story. Do NOT edit `prd.json`, `progress.txt`, `tasks/*.md`, or any file under `scripts/ralph/`. Leave changes uncommitted; the orchestrator runs deterministic validation, collects independent reviewer approval, flips story state, commits once (without story IDs), and pushes immediately.

## Source of Truth

- **PRD:** `tasks/prd-production-hardening.md` (authoritative for this run).
- **Previous architecture PRDs:** `tasks/prd-typescript-rewrite.md`, `tasks/prd-agent-memory.md`.
- **Durable memory:** `progress.txt` (`Codebase Patterns` and latest 2 entries).

## Hard Constraints

1. **Zero runtime dependencies:** `package.json` `dependencies` MUST remain `{}`. Runtime code in `src/**/*.ts` may import ONLY `node:*` built-ins, global `fetch`/`AbortSignal`/`Buffer`/`URL`/`TextEncoder`/`TextDecoder`, and relative `.js` modules.
2. **ESM + NodeNext:** every relative import in TS must include the `.js` extension.
3. **`.mem/` v1 compatibility:** keep all on-disk formats compatible with `python/` (`schema_version = 1`).
4. **Tests:** `node:test` + `node:assert/strict` compiled into `.test-build/`. NEVER hit real network or spawn real `kimi`/`claude` in tests — mock `globalThis.fetch` and `childProcess.spawnSync`. Clean up temp dirs.
5. **Scope:** stay within your story's `ownedPaths`. Never weaken or delete existing tests unless updating an assertion explicitly changed by the story's PRD contract.
6. Do NOT push, do NOT run `npm publish`, and do NOT add AI co-author trailers.

## Required Validation

```bash
npm run typecheck
npm run test:unit
# Plus your story's focused validationCommands
```

## Worker Handoff Format

End your reply with the exact handoff block defined in `scripts/ralph/prompts/coder.md` (`Status`, `Story`, `Commit`, `Files changed`, `Validation`, `Reviewer notes`, `Learnings for future iterations`).
