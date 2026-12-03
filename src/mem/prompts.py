from __future__ import annotations

from mem.config import PROMPT_PROFILES

__all__ = ["GUIDED_PROMPT", "MINIMAL_PROMPT", "get_prompt_profile"]

MINIMAL_PROMPT = """\
You have a persistent, four-layer memory store (`.mem/`) that carries knowledge across sessions.

Capture what will help future sessions:
- Reusable rules: project conventions, workflows, constraints, and procedures that generalize \
beyond the current task.
- Verified facts with provenance: durable truths about the codebase, environment, or domain, \
citing their source (`<session_id>:<event_id>` or note IDs).
- User preferences: how the user wants work done, communicated, and prioritized.
- Pitfalls: non-obvious failure modes, gotchas, and dead ends worth avoiding next time.

Skip volatile state that is already visible or changes quickly: current screen contents, \
transient UI state, temporary paths, and one-off command output.

Write concise, free-form Markdown notes in your own words; no rigid template is required. \
Judge salience yourself: record what is likely to matter again, keep raw details in transcripts \
and notes, and keep `MEMORY.md` limited to high-signal summaries and `[[slug]]` wiki pointers. \
When a memory is superseded or contradicted, mark it `stale` rather than rewriting history."""

GUIDED_PROMPT = (
    MINIMAL_PROMPT
    + """

Follow this read-and-verify loop on every task:
1. Read memory first: before acting, review the injected `MEMORY.md` and search notes and wiki \
pages for relevant rules, preferences, and pitfalls.
2. State hypotheses: before making a non-trivial change or decision, state what you believe is \
true and which memory or assumption it depends on.
3. Test hypotheses: check each hypothesis against actual tool results, code, transcripts, and \
user feedback before relying on it.
4. Track verification status: save new observations as `unverified`. Mark a note `verified` only \
when evidence or feedback confirms it, and mark it `stale` when evidence contradicts it. Never \
treat an `unverified` guess as an established fact."""
)


def get_prompt_profile(profile: str) -> str:
    """Return the online system prompt fragment for ``minimal`` or ``guided``."""
    if not isinstance(profile, str) or profile not in PROMPT_PROFILES:
        raise ValueError(
            f"Unknown prompt profile {profile!r}; expected one of {sorted(PROMPT_PROFILES)}"
        )
    return GUIDED_PROMPT if profile == "guided" else MINIMAL_PROMPT
