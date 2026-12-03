# Ralph Worker Instructions — Mem TypeScript Rewrite

You are an autonomous coding worker in this repository. You execute exactly one story per fresh context.

## Execution Mode

- **Orchestrated mode (Native Subagent Mode):** A story ID is assigned in your prompt. Implement ONLY that story. Do NOT edit `prd.json`, `progress.txt`, `tasks/prd-typescript-rewrite.md`, `tasks/prd-agent-memory.md`, or any file under `scripts/ralph/`. Leave changes uncommitted; the orchestrator runs deterministic validation, collects independent reviewer approval, flips story state, and commits once.

## Source of Truth

- **PRD:** `tasks/prd-typescript-rewrite.md` (authoritative for this TS rewrite).
- **Original architecture & invariants:** `tasks/prd-agent-memory.md`.
- **Python reference implementation:** after US-101, lives in `python/src/mem/*.py` and `python/tests/` (before US-101 lands, it is at root `src/mem/` and `tests/`). Port behavior, edge-case guards, and validation rules faithfully.
- **Durable memory:** `progress.txt` (`Codebase Patterns` and latest 2 entries).

## Hard Constraints

1. **Zero runtime dependencies:** `package.json` `dependencies` MUST remain `{}`. Runtime code in `src/**/*.ts` may import ONLY `node:*` built-ins, global `fetch`/`AbortSignal`/`Buffer`/`URL`/`TextEncoder`, and relative `.js` modules. `typescript` and `@types/node` are devDependencies ONLY.
2. **ESM + NodeNext:** every relative import in TS must include the `.js` extension (`import { MemStore } from "./store.js"`).
3. **`.mem/` v1 compatibility:** on-disk formats must match Python byte-for-byte (canonical JSON with recursively sorted keys for transcript SHA-256, strict `\n` line splitting, frontmatter syntax, `estimateTokens` per Unicode code point, `MEMORY.md` 200-line / 25,600-byte hard budget, never silently truncate).
4. **Tests:** use `node:test` + `node:assert/strict` in `test/unit/*.test.ts` and `test/e2e/*.test.ts`. NEVER hit real network/LLMs in tests — mock `globalThis.fetch` and `child_process.spawnSync`. Clean up temp dirs.
5. **Scope:** stay within your story's `ownedPaths` (`package-lock.json` may change only if `package.json` changes, which requires `dependencies` to stay empty). Do NOT create later stories' files (except the lazy `import("./mcp.js")` dispatch explicitly assigned to US-113).
6. **Never weaken or delete tests** to get green. Report `Status: BLOCKED` if a spec contradiction exists.
7. Do NOT push, do NOT run `npm publish`, and do NOT add AI co-author trailers.

## Required Validation

Run from the repository root:

```bash
npm run typecheck
npm run test:unit
# Plus your story's focused validationCommands, e.g.:
npm run build:test && node --test .test-build/test/unit/<module>.test.js
```

## Worker Handoff Format

End your reply with the exact handoff block defined in `scripts/ralph/prompts/coder.md` (`Status`, `Story`, `Commit`, `Files changed`, `Validation`, `Reviewer notes`, `Learnings for future iterations`).
