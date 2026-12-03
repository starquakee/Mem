import { PROMPT_PROFILES } from "./config.js";

export const MINIMAL_PROMPT = `You have a persistent, four-layer memory store (\`.mem/\`) that carries knowledge across sessions.

Capture what will help future sessions:
- Reusable rules: project conventions, workflows, constraints, and procedures that generalize beyond the current task.
- Verified facts with provenance: durable truths about the codebase, environment, or domain, citing their source (\`<session_id>:<event_id>\` or note IDs).
- User preferences: how the user wants work done, communicated, and prioritized.
- Pitfalls: non-obvious failure modes, gotchas, and dead ends worth avoiding next time.

Skip volatile state that is already visible or changes quickly: current screen contents, transient UI state, temporary paths, and one-off command output.

Write concise, free-form Markdown notes in your own words; no rigid template is required. Judge salience yourself: record what is likely to matter again, keep raw details in transcripts and notes, and keep \`MEMORY.md\` limited to high-signal summaries and \`[[slug]]\` wiki pointers. When a memory is superseded or contradicted, mark it \`stale\` rather than rewriting history.`;

export const GUIDED_PROMPT =
  MINIMAL_PROMPT +
  `

Follow this read-and-verify loop on every task:
1. Read memory first: before acting, review the injected \`MEMORY.md\` and search notes and wiki pages for relevant rules, preferences, and pitfalls.
2. State hypotheses: before making a non-trivial change or decision, state what you believe is true and which memory or assumption it depends on.
3. Test hypotheses: check each hypothesis against actual tool results, code, transcripts, and user feedback before relying on it.
4. Track verification status: save new observations as \`unverified\`. Mark a note \`verified\` only when evidence or feedback confirms it, and mark it \`stale\` when evidence contradicts it. Never treat an \`unverified\` guess as an established fact.`;

function typeName(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  return typeof value;
}

function describeValue(value: unknown): string {
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "bigint" || typeof value === "symbol") {
    return String(value);
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return typeName(value);
  }
}

export function getPromptProfile(profile: unknown): string {
  if (typeof profile !== "string" || !(PROMPT_PROFILES as readonly string[]).includes(profile)) {
    const allowed = JSON.stringify([...PROMPT_PROFILES].sort());
    throw new Error(`Unknown prompt profile ${describeValue(profile)}; expected one of ${allowed}`);
  }
  return profile === "guided" ? GUIDED_PROMPT : MINIMAL_PROMPT;
}
