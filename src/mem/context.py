from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

from mem.models import estimate_tokens, is_valid_slug
from mem.store import MemStore, atomic_write_text

__all__ = [
    "WIKI_LINK_RE",
    "BudgetExceededError",
    "BudgetUsage",
    "ContextManager",
    "count_lines",
    "extract_links",
]

WIKI_LINK_RE = re.compile(r"\[\[([^\[\]|\r\n]+)(?:\|[^\[\]\r\n]*)?\]\]")


def count_lines(text: str) -> int:
    """Count '\\n'-delimited lines; empty text has 0 lines and a trailing '\\n' adds none."""
    if not isinstance(text, str):
        raise ValueError(f"text must be a str, got {type(text).__name__}")
    if not text:
        return 0
    return text.count("\n") + (0 if text.endswith("\n") else 1)


def extract_links(text: str) -> list[str]:
    """Return [[slug]] and [[slug|Label]] targets in order of appearance."""
    if not isinstance(text, str):
        raise ValueError(f"text must be a str, got {type(text).__name__}")
    targets: list[str] = []
    for match in WIKI_LINK_RE.finditer(text):
        target = match.group(1).strip()
        if target:
            targets.append(target)
    return targets


@dataclass(frozen=True)
class BudgetUsage:
    lines: int
    bytes: int
    estimated_tokens: int
    within_lines: bool
    within_bytes: bool
    within_budget: bool

    def __post_init__(self) -> None:
        for name in ("lines", "bytes", "estimated_tokens"):
            value = getattr(self, name)
            if isinstance(value, bool) or not isinstance(value, int) or value < 0:
                raise ValueError(f"{name} must be a non-negative int, got {value!r}")
        for name in ("within_lines", "within_bytes", "within_budget"):
            value = getattr(self, name)
            if not isinstance(value, bool):
                raise ValueError(f"{name} must be a bool, got {type(value).__name__}")
        if self.within_budget != (self.within_lines and self.within_bytes):
            raise ValueError("within_budget must equal within_lines and within_bytes")

    def to_dict(self) -> dict[str, Any]:
        return {
            "lines": self.lines,
            "bytes": self.bytes,
            "estimated_tokens": self.estimated_tokens,
            "within_lines": self.within_lines,
            "within_bytes": self.within_bytes,
            "within_budget": self.within_budget,
        }


class BudgetExceededError(ValueError):
    """Raised when MEMORY.md exceeds configured line or UTF-8 byte limits."""

    def __init__(self, usage: BudgetUsage, message: str | None = None) -> None:
        if not isinstance(usage, BudgetUsage):
            raise ValueError(f"usage must be a BudgetUsage, got {type(usage).__name__}")
        self.usage = usage
        if message is None:
            parts: list[str] = []
            if not usage.within_lines:
                parts.append(f"lines={usage.lines}")
            if not usage.within_bytes:
                parts.append(f"bytes={usage.bytes}")
            detail = ", ".join(parts) if parts else "within_budget=False"
            message = f"MEMORY.md exceeds context budget ({detail})"
        super().__init__(message)


class ContextManager:
    """Layer 4 bounded MEMORY.md loader with a hard line and UTF-8 byte budget guard."""

    def __init__(self, store: MemStore) -> None:
        self.store = store

    def measure(self, text: str) -> BudgetUsage:
        """Measure text against the store's current MEMORY.md budget configuration."""
        if not isinstance(text, str):
            raise ValueError(f"text must be a str, got {type(text).__name__}")
        config = self.store.read_config()
        lines = count_lines(text)
        num_bytes = len(text.encode("utf-8"))
        within_lines = lines <= config.max_context_lines
        within_bytes = num_bytes <= config.max_context_bytes
        return BudgetUsage(
            lines=lines,
            bytes=num_bytes,
            estimated_tokens=estimate_tokens(text),
            within_lines=within_lines,
            within_bytes=within_bytes,
            within_budget=within_lines and within_bytes,
        )

    def validate(self, text: str) -> None:
        """Raise BudgetExceededError when text exceeds line or UTF-8 byte limits."""
        usage = self.measure(text)
        if usage.within_budget:
            return
        config = self.store.read_config()
        reasons: list[str] = []
        if not usage.within_lines:
            reasons.append(f"lines {usage.lines} > max_context_lines {config.max_context_lines}")
        if not usage.within_bytes:
            reasons.append(f"bytes {usage.bytes} > max_context_bytes {config.max_context_bytes}")
        raise BudgetExceededError(usage, "MEMORY.md over budget: " + "; ".join(reasons))

    def load(self, strict: bool = True) -> str:
        """Return MEMORY.md verbatim without ever slicing lines or bytes.

        With strict=True (default), raises BudgetExceededError when over budget.
        With strict=False, returns the full raw content so callers can measure
        and report over-budget files themselves.
        """
        if not isinstance(strict, bool):
            raise ValueError(f"strict must be a bool, got {type(strict).__name__}")
        path = self.store.memory_path
        try:
            with path.open("r", encoding="utf-8", newline="") as handle:
                text = handle.read()
        except UnicodeDecodeError as exc:
            raise ValueError(f"MEMORY.md at {path} is not valid UTF-8: {exc}") from exc
        if strict:
            self.validate(text)
        return text

    def write(self, text: str) -> None:
        """Validate budget before atomically writing MEMORY.md.

        Over-budget content raises BudgetExceededError before any disk write,
        leaving the previous MEMORY.md untouched.
        """
        self.validate(text)
        atomic_write_text(self.store.memory_path, text)

    @staticmethod
    def extract_links(text: str) -> list[str]:
        """Return [[slug]] and [[slug|Label]] targets in order of appearance."""
        return extract_links(text)

    def broken_links(self, text: str | None = None) -> list[str]:
        """Return sorted unique link targets lacking an existing wiki/<slug>.md file.

        Invalid slugs (including path traversal) are always reported as broken.
        Checks on-disk MEMORY.md when text is None, or the provided text.
        """
        content = self.load(strict=False) if text is None else text
        wiki_dir = self.store.wiki_dir
        missing: set[str] = set()
        for target in extract_links(content):
            if not is_valid_slug(target) or not (wiki_dir / f"{target}.md").is_file():
                missing.add(target)
        return sorted(missing)
