from __future__ import annotations

import json
import re
from typing import Any, Protocol, runtime_checkable

__all__ = [
    "DREAM_STAGES",
    "SYSTEM_PROMPT",
    "Dreamer",
    "DreamerError",
    "build_stage_prompt",
    "extract_json",
]

DREAM_STAGES = ("audit", "consolidate", "curate")

SYSTEM_PROMPT = (
    "You are the offline Dreaming engine for a four-layer agent memory system "
    "(transcripts, notes, wiki, bounded MEMORY.md). "
    "Return ONLY one valid JSON object matching the requested stage schema. "
    "Preserve note IDs and session:event provenance citations verbatim."
)

_FENCED_BLOCK_RE = re.compile(r"```([^\r\n`]*?)(?:\r?\n|[ \t]+)(.*?)```", re.DOTALL)


class DreamerError(RuntimeError):
    """Raised when a Dreamer backend fails or returns output that is not a valid JSON object."""


@runtime_checkable
class Dreamer(Protocol):
    """Offline consolidation backend invoked for each Dreaming stage."""

    def complete_json(self, stage: str, payload: dict[str, Any]) -> dict[str, Any]:
        """Run ``stage`` on ``payload`` and return a JSON-object result."""
        ...


def _require_object(value: Any, source: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise DreamerError(f"Expected a JSON object from {source}, got {type(value).__name__}")
    return value


def build_stage_prompt(stage: str, payload: dict[str, Any]) -> str:
    """Render a deterministic user prompt requesting a single JSON object for ``stage``."""
    if not isinstance(stage, str) or not stage.strip():
        raise ValueError(f"stage must be a non-empty string, got {stage!r}")
    if not isinstance(payload, dict):
        raise ValueError(f"payload must be a dict, got {type(payload).__name__}")
    try:
        rendered = json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True)
    except (TypeError, ValueError) as exc:
        raise DreamerError(f"Payload for stage {stage!r} is not JSON-serializable: {exc}") from exc
    return (
        f"Dreaming stage: {stage}\n\n"
        "Return ONLY a single valid JSON object for this stage "
        "(raw JSON or a ```json fenced block; no commentary).\n\n"
        f"Payload:\n{rendered}\n"
    )


def extract_json(text: str) -> dict[str, Any]:
    """Parse a JSON object from raw text, a ```json fenced block, or surrounding prose.

    Non-object JSON values (arrays, strings, numbers, booleans, null) and malformed
    JSON raise ``DreamerError``.
    """
    if not isinstance(text, str):
        raise DreamerError(f"Expected response text as str, got {type(text).__name__}")
    stripped = text.strip()
    if not stripped:
        raise DreamerError("Cannot extract JSON from an empty response")

    try:
        parsed = json.loads(stripped)
    except json.JSONDecodeError:
        parsed = None
    else:
        return _require_object(parsed, "response")

    decoder = json.JSONDecoder()
    last_error: json.JSONDecodeError | None = None
    for match in _FENCED_BLOCK_RE.finditer(stripped):
        language = match.group(1).strip().lower()
        if language not in {"", "json"}:
            continue
        candidate = match.group(2).strip()
        if not candidate:
            continue
        try:
            block_value = json.loads(candidate)
        except json.JSONDecodeError as exc:
            last_error = exc
            continue
        return _require_object(block_value, "fenced block")

    for index, char in enumerate(stripped):
        if char != "{":
            continue
        try:
            value, _ = decoder.raw_decode(stripped, index)
        except json.JSONDecodeError as exc:
            last_error = exc
            continue
        return _require_object(value, "response")

    detail = f": {last_error}" if last_error is not None else ""
    snippet = stripped[:200]
    raise DreamerError(f"No valid JSON object found in response{detail} (snippet: {snippet!r})")
