from __future__ import annotations

import subprocess
from typing import Any

from mem.llm.base import Dreamer, DreamerError, build_stage_prompt, extract_json
from mem.llm.openai_compat import OpenAICompatibleDreamer
from mem.llm.scripted import ScriptedDreamer

__all__ = ["CLIDreamer", "create_dreamer"]

DEFAULT_COMMAND = "kimi"


class CLIDreamer:
    """Dreamer backend running a local agent CLI such as ``kimi -p`` or ``claude -p``."""

    def __init__(self, command: list[str] | None = None, timeout: float = 300) -> None:
        if command is None:
            command = [DEFAULT_COMMAND]
        if isinstance(command, (str, bytes)) or not isinstance(command, list) or not command:
            raise ValueError("command must be a non-empty list of argument strings")
        for part in command:
            if not isinstance(part, str) or not part.strip():
                raise ValueError(f"command arguments must be non-empty strings, got {part!r}")
        if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or timeout <= 0:
            raise ValueError(f"timeout must be a positive number, got {timeout!r}")
        self.command = list(command)
        self.timeout = float(timeout)

    def complete_json(self, stage: str, payload: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(stage, str) or not stage.strip():
            raise ValueError(f"stage must be a non-empty string, got {stage!r}")
        if not isinstance(payload, dict):
            raise ValueError(f"payload must be a dict, got {type(payload).__name__}")

        prompt = build_stage_prompt(stage, payload)
        argv = [*self.command, "-p", prompt]
        try:
            completed = subprocess.run(
                argv,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                stdin=subprocess.DEVNULL,
                timeout=self.timeout,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise DreamerError(
                f"CLI {self.command[0]!r} timed out after {self.timeout}s"
            ) from exc
        except FileNotFoundError as exc:
            raise DreamerError(f"CLI executable not found: {self.command[0]!r}") from exc
        except OSError as exc:
            raise DreamerError(f"Failed to execute CLI {self.command[0]!r}: {exc}") from exc

        if completed.returncode != 0:
            detail = (completed.stderr or completed.stdout or "").strip()
            raise DreamerError(
                f"CLI {self.command[0]!r} exited with code {completed.returncode}: {detail[:500]}"
            )
        try:
            return extract_json(completed.stdout)
        except DreamerError as exc:
            raise DreamerError(f"CLI {self.command[0]!r} returned invalid JSON: {exc}") from exc


def create_dreamer(provider: str, **kwargs: Any) -> Dreamer:
    """Create a Dreamer backend for ``scripted``, ``openai``, ``kimi``, or ``claude``."""
    if not isinstance(provider, str):
        raise ValueError(f"provider must be a string, got {type(provider).__name__}")
    name = provider.strip().lower()
    if name == "scripted":
        return ScriptedDreamer(**kwargs)
    if name == "openai":
        return OpenAICompatibleDreamer(**kwargs)
    if name in {"kimi", "claude"}:
        kwargs.setdefault("command", [name])
        return CLIDreamer(**kwargs)
    raise ValueError(
        f"Unknown dreamer provider {provider!r}; expected 'scripted', 'openai', 'kimi', or 'claude'"
    )
