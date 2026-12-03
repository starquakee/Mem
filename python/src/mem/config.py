from __future__ import annotations

import math
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Self

PROMPT_PROFILES = frozenset({"minimal", "guided"})

_CONFIG_FIELDS = frozenset(
    {"max_context_lines", "max_context_bytes", "prompt_profile", "borges_ratio_warn"}
)


@dataclass
class MemConfig:
    max_context_lines: int = 200
    max_context_bytes: int = 25600
    prompt_profile: str = "minimal"
    borges_ratio_warn: float = 0.8

    def __post_init__(self) -> None:
        self.validate()

    def validate(self) -> None:
        for name in ("max_context_lines", "max_context_bytes"):
            value = getattr(self, name)
            if isinstance(value, bool) or not isinstance(value, int):
                raise ValueError(f"{name} must be an int, got {type(value).__name__}")
            if value <= 0:
                raise ValueError(f"{name} must be positive, got {value}")
        if self.prompt_profile not in PROMPT_PROFILES:
            allowed = sorted(PROMPT_PROFILES)
            raise ValueError(
                f"Unknown prompt_profile {self.prompt_profile!r}; expected one of {allowed}"
            )
        ratio = self.borges_ratio_warn
        if isinstance(ratio, bool) or not isinstance(ratio, (int, float)):
            raise ValueError(f"borges_ratio_warn must be a number, got {type(ratio).__name__}")
        if not math.isfinite(ratio) or ratio <= 0:
            raise ValueError(f"borges_ratio_warn must be a finite positive number, got {ratio}")
        self.borges_ratio_warn = float(ratio)

    def to_dict(self) -> dict[str, Any]:
        return {
            "max_context_lines": self.max_context_lines,
            "max_context_bytes": self.max_context_bytes,
            "prompt_profile": self.prompt_profile,
            "borges_ratio_warn": self.borges_ratio_warn,
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> Self:
        if not isinstance(data, Mapping):
            raise ValueError(f"MemConfig.from_dict expects a mapping, got {type(data).__name__}")
        unknown = data.keys() - _CONFIG_FIELDS
        if unknown:
            raise ValueError(f"Unknown MemConfig fields: {sorted(unknown)}")
        return cls(**{key: data[key] for key in _CONFIG_FIELDS if key in data})
