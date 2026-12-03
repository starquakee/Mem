from __future__ import annotations

from collections.abc import Callable, Mapping
from typing import Any, ClassVar

from mem.llm.base import DreamerError

__all__ = ["ScriptedDreamer", "StageHandler"]

StageHandler = Callable[[dict[str, Any]], dict[str, Any]]


def _default_audit(payload: dict[str, Any]) -> dict[str, Any]:
    return {"corrections": []}


def _default_consolidate(payload: dict[str, Any]) -> dict[str, Any]:
    return {"pages": [], "archive_notes": [], "link_repairs": []}


def _default_curate(payload: dict[str, Any]) -> dict[str, Any]:
    return {
        "memory_md": payload.get("current_memory_md", ""),
        "promoted": [],
        "demoted": [],
    }


class ScriptedDreamer:
    """Deterministic offline Dreamer driven by per-stage callables.

    Custom ``handlers`` passed to ``__init__`` always take precedence over defaults.
    Built-in stage fallbacks live in ``DEFAULT_HANDLERS`` and can be extended via
    ``register_default_handler`` or overridden per subclass via ``default_handler``.
    """

    DEFAULT_HANDLERS: ClassVar[dict[str, StageHandler]] = {
        "audit": _default_audit,
        "consolidate": _default_consolidate,
        "curate": _default_curate,
    }

    def __init__(self, handlers: Mapping[str, StageHandler] | None = None) -> None:
        if handlers is None:
            handlers = {}
        if not isinstance(handlers, Mapping):
            kind = type(handlers).__name__
            raise ValueError(f"handlers must be a mapping of stage names to callables, got {kind}")
        copied: dict[str, StageHandler] = {}
        for stage, handler in handlers.items():
            if not isinstance(stage, str) or not stage.strip():
                raise ValueError(f"handler stage names must be non-empty strings, got {stage!r}")
            if not callable(handler):
                raise ValueError(
                    f"handler for stage {stage!r} must be callable, got {type(handler).__name__}"
                )
            copied[stage] = handler
        self.handlers: dict[str, StageHandler] = copied

    @classmethod
    def register_default_handler(cls, stage: str, handler: StageHandler) -> None:
        """Register or replace the fallback handler for ``stage`` on this class."""
        if not isinstance(stage, str) or not stage.strip():
            raise ValueError(f"stage must be a non-empty string, got {stage!r}")
        if not callable(handler):
            raise ValueError(f"handler must be callable, got {type(handler).__name__}")
        cls.DEFAULT_HANDLERS[stage] = handler

    def has_custom_handler(self, stage: str) -> bool:
        """Return True when an explicit handler was supplied for ``stage``."""
        return stage in self.handlers

    def default_handler(self, stage: str) -> StageHandler | None:
        """Resolve the fallback handler for ``stage`` (subclasses may override)."""
        return self.DEFAULT_HANDLERS.get(stage)

    def complete_json(self, stage: str, payload: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(stage, str) or not stage.strip():
            raise ValueError(f"stage must be a non-empty string, got {stage!r}")
        if not isinstance(payload, dict):
            raise ValueError(f"payload must be a dict, got {type(payload).__name__}")

        handler = self.handlers.get(stage)
        if handler is None:
            handler = self.default_handler(stage)
        if handler is None:
            raise DreamerError(f"No handler registered for dream stage {stage!r}")

        result = handler(payload)
        if not isinstance(result, dict):
            raise DreamerError(
                f"Handler for stage {stage!r} returned {type(result).__name__}, expected dict"
            )
        return dict(result)
