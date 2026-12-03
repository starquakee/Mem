from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from typing import Any

from mem.llm.base import SYSTEM_PROMPT, DreamerError, build_stage_prompt, extract_json

__all__ = ["DEFAULT_BASE_URL", "OpenAICompatibleDreamer"]

DEFAULT_BASE_URL = "https://api.openai.com/v1"


def _resolve_setting(value: str | None, env_name: str) -> str | None:
    candidate = value if value is not None else os.environ.get(env_name)
    if candidate is None:
        return None
    if not isinstance(candidate, str):
        raise ValueError(f"{env_name} must be a string, got {type(candidate).__name__}")
    stripped = candidate.strip()
    return stripped or None


def _validate_timeout(timeout: float) -> float:
    if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or timeout <= 0:
        raise ValueError(f"timeout must be a positive number, got {timeout!r}")
    return float(timeout)


def _extract_message_content(envelope: Any) -> str:
    if not isinstance(envelope, dict):
        raise DreamerError("OpenAI-compatible response must be a JSON object")
    choices = envelope.get("choices")
    if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
        error = envelope.get("error")
        if isinstance(error, dict) and isinstance(error.get("message"), str):
            raise DreamerError(f"OpenAI-compatible API error: {error['message']}")
        raise DreamerError("OpenAI-compatible response missing choices[0].message.content")
    choice = choices[0]
    message = choice.get("message")
    content = message.get("content") if isinstance(message, dict) else choice.get("text")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = [
            part["text"]
            for part in content
            if isinstance(part, dict) and isinstance(part.get("text"), str)
        ]
        if parts:
            return "".join(parts)
    raise DreamerError("OpenAI-compatible response missing choices[0].message.content")


class OpenAICompatibleDreamer:
    """Dreamer backend calling an OpenAI-compatible ``{base_url}/chat/completions`` API."""

    def __init__(
        self,
        model: str | None = None,
        base_url: str | None = None,
        api_key: str | None = None,
        timeout: float = 60,
    ) -> None:
        self.model = _resolve_setting(model, "MEM_LLM_MODEL")
        resolved_url = _resolve_setting(base_url, "OPENAI_BASE_URL") or DEFAULT_BASE_URL
        self.base_url = resolved_url.rstrip("/")
        self.api_key = _resolve_setting(api_key, "OPENAI_API_KEY")
        self.timeout = _validate_timeout(timeout)

    def complete_json(self, stage: str, payload: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(stage, str) or not stage.strip():
            raise ValueError(f"stage must be a non-empty string, got {stage!r}")
        if not isinstance(payload, dict):
            raise ValueError(f"payload must be a dict, got {type(payload).__name__}")
        if not self.api_key:
            raise DreamerError("Missing API key: pass api_key or set OPENAI_API_KEY")
        if not self.model:
            raise DreamerError("Missing model: pass model or set MEM_LLM_MODEL")

        body = {
            "model": self.model,
            "messages": [
                {"role": "system", "content": SYSTEM_PROMPT},
                {"role": "user", "content": build_stage_prompt(stage, payload)},
            ],
            "temperature": 0,
        }
        request = urllib.request.Request(
            url=f"{self.base_url}/chat/completions",
            data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
            headers={
                "Authorization": f"Bearer {self.api_key}",
                "Content-Type": "application/json",
                "Accept": "application/json",
            },
            method="POST",
        )

        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                status = getattr(response, "status", None)
                raw = response.read()
                if isinstance(status, int) and status >= 400:
                    raise DreamerError(f"OpenAI-compatible HTTP {status}: {_decode(raw)[:500]}")
        except urllib.error.HTTPError as exc:
            detail = _decode(exc.read())[:500] if hasattr(exc, "read") else str(exc)
            raise DreamerError(f"OpenAI-compatible HTTP {exc.code}: {detail}") from exc
        except urllib.error.URLError as exc:
            raise DreamerError(f"OpenAI-compatible request failed: {exc.reason}") from exc
        except TimeoutError as exc:
            raise DreamerError(
                f"OpenAI-compatible request timed out after {self.timeout}s"
            ) from exc
        except OSError as exc:
            raise DreamerError(f"OpenAI-compatible request failed: {exc}") from exc

        text = _decode(raw)
        try:
            envelope = json.loads(text)
        except json.JSONDecodeError as exc:
            raise DreamerError(f"OpenAI-compatible response was not valid JSON: {exc}") from exc
        content = _extract_message_content(envelope)
        return extract_json(content)


def _decode(raw: bytes | str) -> str:
    if isinstance(raw, bytes):
        return raw.decode("utf-8", errors="replace")
    return str(raw)
