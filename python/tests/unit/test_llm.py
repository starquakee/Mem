from __future__ import annotations

import io
import json
import subprocess
import urllib.error
from collections.abc import Iterator
from typing import Any, Self
from unittest import mock

import pytest

from mem.llm import (
    DEFAULT_BASE_URL,
    CLIDreamer,
    Dreamer,
    DreamerError,
    OpenAICompatibleDreamer,
    ScriptedDreamer,
    create_dreamer,
    extract_json,
)

ENV_VARS = ("MEM_LLM_MODEL", "OPENAI_BASE_URL", "OPENAI_API_KEY")


@pytest.fixture(autouse=True)
def clean_llm_env(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    for name in ENV_VARS:
        monkeypatch.delenv(name, raising=False)
    yield


class FakeHTTPResponse:
    def __init__(self, body: bytes | str, status: int = 200) -> None:
        self._body = body.encode("utf-8") if isinstance(body, str) else body
        self.status = status

    def read(self) -> bytes:
        return self._body

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *args: object) -> None:
        return None


def openai_envelope(content: str) -> str:
    return json.dumps({"choices": [{"message": {"role": "assistant", "content": content}}]})


# --- Protocol and factory ---


@pytest.mark.parametrize(
    ("provider", "expected_type"),
    [
        ("scripted", ScriptedDreamer),
        ("openai", OpenAICompatibleDreamer),
        ("kimi", CLIDreamer),
        ("claude", CLIDreamer),
        ("  KiMi  ", CLIDreamer),
    ],
)
def test_create_dreamer_returns_dreamer_protocol(
    provider: str, expected_type: type[Any]
) -> None:
    dreamer = create_dreamer(provider)
    assert isinstance(dreamer, expected_type)
    assert isinstance(dreamer, Dreamer)


@pytest.mark.parametrize("bad_provider", ["", "anthropic", "gpt", None, 123, ["kimi"]])
def test_create_dreamer_rejects_unknown_provider(bad_provider: object) -> None:
    with pytest.raises(ValueError, match="provider"):
        create_dreamer(bad_provider)  # type: ignore[arg-type]


def test_create_dreamer_forwards_kwargs() -> None:
    def handler(payload: dict[str, Any]) -> dict[str, Any]:
        return {"corrections": [{"note_id": payload["note_id"]}]}

    scripted = create_dreamer("scripted", handlers={"audit": handler})
    assert isinstance(scripted, ScriptedDreamer)
    result = scripted.complete_json("audit", {"note_id": "n1"})
    assert result == {"corrections": [{"note_id": "n1"}]}

    cli = create_dreamer("claude", timeout=12)
    assert isinstance(cli, CLIDreamer)
    assert cli.command == ["claude"]
    assert cli.timeout == 12


# --- extract_json ---


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ('{"corrections": []}', {"corrections": []}),
        ('  \n  {"a": 1, "b": [true, null, "你好"]}  \n', {"a": 1, "b": [True, None, "你好"]}),
        (
            "```json\n{\"pages\": [], \"archive_notes\": []}\n```",
            {"pages": [], "archive_notes": []},
        ),
        ("```json\n{\"a\": 1}```", {"a": 1}),
        ("```JSON\r\n{\"a\": 1}\r\n```", {"a": 1}),
        ("```\n{\"a\": 1}\n```", {"a": 1}),
        (
            'Output:\n```json\n{"promoted": ["n1"], "demoted": []}\n```\nDone.',
            {"promoted": ["n1"], "demoted": []},
        ),
        (
            'Result: {"corrections": [{"note_id": "n1"}]} (end)',
            {"corrections": [{"note_id": "n1"}]},
        ),
        ('{"a": 1}\n\nNote: trailing explanation after raw JSON.', {"a": 1}),
        (
            '```bash\nls -la\n```\n```json\n{"ok": true}\n```',
            {"ok": True},
        ),
    ],
)
def test_extract_json_parses_objects(text: str, expected: dict[str, Any]) -> None:
    assert extract_json(text) == expected


@pytest.mark.parametrize(
    "text",
    [
        "[1, 2, 3]",
        "[]",
        '"just a string"',
        "42",
        "3.14",
        "true",
        "false",
        "null",
        "```json\n[1, 2, 3]\n```",
        "```json\n\"string\"\n```",
    ],
)
def test_extract_json_rejects_non_object_json(text: str) -> None:
    with pytest.raises(DreamerError, match="JSON object"):
        extract_json(text)


@pytest.mark.parametrize(
    "text",
    [
        "",
        "   \n\t  ",
        "No JSON here at all.",
        '{"unterminated": ',
        "```json\n{broken: true}\n```",
        "```python\nprint({'a': 1})\n```",
    ],
)
def test_extract_json_rejects_invalid_or_missing_json(text: str) -> None:
    with pytest.raises(DreamerError):
        extract_json(text)


@pytest.mark.parametrize("bad_input", [None, 123, {"a": 1}, ["a"], b'{"a": 1}'])
def test_extract_json_rejects_non_string_input(bad_input: object) -> None:
    with pytest.raises(DreamerError, match="str"):
        extract_json(bad_input)  # type: ignore[arg-type]


# --- ScriptedDreamer ---


def test_scripted_dreamer_default_stage_responses() -> None:
    dreamer = ScriptedDreamer()

    assert dreamer.complete_json("audit", {"notes": []}) == {"corrections": []}
    assert dreamer.complete_json("consolidate", {"notes": []}) == {
        "pages": [],
        "archive_notes": [],
        "link_repairs": [],
    }
    assert dreamer.complete_json("curate", {"current_memory_md": "# Memory Index\n"}) == {
        "memory_md": "# Memory Index\n",
        "promoted": [],
        "demoted": [],
    }
    assert dreamer.complete_json("curate", {}) == {
        "memory_md": "",
        "promoted": [],
        "demoted": [],
    }


def test_scripted_dreamer_custom_handlers_override_defaults_and_receive_payload() -> None:
    seen: list[dict[str, Any]] = []

    def custom_audit(payload: dict[str, Any]) -> dict[str, Any]:
        seen.append(payload)
        return {"corrections": [{"note_id": "note-1", "new_status": "verified"}]}

    dreamer = ScriptedDreamer(handlers={"audit": custom_audit})
    payload = {"notes": [{"id": "note-1"}]}
    result = dreamer.complete_json("audit", payload)

    assert result == {"corrections": [{"note_id": "note-1", "new_status": "verified"}]}
    assert seen == [payload]
    assert dreamer.has_custom_handler("audit") is True
    assert dreamer.has_custom_handler("consolidate") is False
    assert dreamer.complete_json("consolidate", {}) == {
        "pages": [],
        "archive_notes": [],
        "link_repairs": [],
    }


def test_scripted_dreamer_supports_custom_stages_and_defensive_copies() -> None:
    handlers = {"custom": lambda payload: {"echo": payload["value"], "items": []}}
    dreamer = ScriptedDreamer(handlers=handlers)
    handlers.clear()

    first = dreamer.complete_json("custom", {"value": 7})
    first["items"].append("mutated")
    second = dreamer.complete_json("custom", {"value": 7})

    assert second == {"echo": 7, "items": []}
    with pytest.raises(DreamerError, match="No handler registered.*unknown-stage"):
        ScriptedDreamer().complete_json("unknown-stage", {})


def test_scripted_dreamer_default_handlers_are_extensible_without_touching_custom() -> None:
    class RuleBasedDreamer(ScriptedDreamer):
        def default_handler(self, stage: str):  # type: ignore[no-untyped-def]
            if stage == "audit":
                return lambda payload: {"corrections": [{"rule": "east->west"}]}
            return super().default_handler(stage)

    custom = ScriptedDreamer(handlers={"audit": lambda payload: {"corrections": []}})
    rule_based = RuleBasedDreamer()

    assert rule_based.has_custom_handler("audit") is False
    assert rule_based.complete_json("audit", {}) == {"corrections": [{"rule": "east->west"}]}
    assert custom.complete_json("audit", {}) == {"corrections": []}

    original = ScriptedDreamer.DEFAULT_HANDLERS.get("audit")
    try:
        ScriptedDreamer.register_default_handler(
            "audit", lambda payload: {"corrections": [{"registered": True}]}
        )
        assert rule_based.complete_json("audit", {}) == {"corrections": [{"rule": "east->west"}]}
        assert ScriptedDreamer().complete_json("audit", {}) == {
            "corrections": [{"registered": True}]
        }
        assert custom.complete_json("audit", {}) == {"corrections": []}
    finally:
        if original is not None:
            ScriptedDreamer.DEFAULT_HANDLERS["audit"] = original


@pytest.mark.parametrize(
    "handlers",
    [
        ["not", "a", "mapping"],
        {"audit": "not-callable"},
        {"": lambda payload: {}},
        {123: lambda payload: {}},
    ],
)
def test_scripted_dreamer_rejects_invalid_handlers(handlers: object) -> None:
    with pytest.raises(ValueError):
        ScriptedDreamer(handlers=handlers)  # type: ignore[arg-type]


def test_scripted_dreamer_rejects_non_dict_handler_result_and_bad_arguments() -> None:
    dreamer = ScriptedDreamer(handlers={"audit": lambda payload: []})  # type: ignore[dict-item]
    with pytest.raises(DreamerError, match="expected dict"):
        dreamer.complete_json("audit", {})

    with pytest.raises(ValueError, match="stage"):
        dreamer.complete_json("", {})
    with pytest.raises(ValueError, match="payload"):
        dreamer.complete_json("audit", [])  # type: ignore[arg-type]


# --- OpenAICompatibleDreamer ---


def test_openai_dreamer_posts_chat_completion_and_parses_json(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "env-key")
    monkeypatch.setenv("MEM_LLM_MODEL", "env-model")
    monkeypatch.setenv("OPENAI_BASE_URL", "https://env.example/v1")

    dreamer = OpenAICompatibleDreamer(
        model="gpt-test",
        base_url="https://api.example.com/v1/",
        api_key="explicit-key",
        timeout=15,
    )
    reply = '```json\n{"corrections": [{"note_id": "note-1", "new_status": "stale"}]}\n```'
    with mock.patch(
        "urllib.request.urlopen", return_value=FakeHTTPResponse(openai_envelope(reply))
    ) as urlopen:
        result = dreamer.complete_json("audit", {"notes": [{"id": "note-1", "body": "月见山"}]})

    assert result == {"corrections": [{"note_id": "note-1", "new_status": "stale"}]}
    urlopen.assert_called_once()
    request = urlopen.call_args.args[0]
    assert urlopen.call_args.kwargs["timeout"] == 15
    assert request.full_url == "https://api.example.com/v1/chat/completions"
    assert request.get_method() == "POST"
    assert request.get_header("Authorization") == "Bearer explicit-key"
    assert request.get_header("Content-type") == "application/json"

    body = json.loads(request.data.decode("utf-8"))
    assert body["model"] == "gpt-test"
    assert body["temperature"] == 0
    assert [m["role"] for m in body["messages"]] == ["system", "user"]
    assert "audit" in body["messages"][1]["content"]
    assert "月见山" in body["messages"][1]["content"]


def test_openai_dreamer_reads_environment_and_default_base_url() -> None:
    dreamer = OpenAICompatibleDreamer()
    assert dreamer.base_url == DEFAULT_BASE_URL

    with mock.patch.dict(
        "os.environ",
        {
            "MEM_LLM_MODEL": "env-model",
            "OPENAI_API_KEY": "env-key",
            "OPENAI_BASE_URL": "http://localhost:11434/v1/",
        },
    ):
        configured = OpenAICompatibleDreamer()
        with mock.patch(
            "urllib.request.urlopen",
            return_value=FakeHTTPResponse(openai_envelope('{"pages": []}')),
        ) as urlopen:
            assert configured.complete_json("consolidate", {}) == {"pages": []}

    request = urlopen.call_args.args[0]
    assert request.full_url == "http://localhost:11434/v1/chat/completions"
    assert request.get_header("Authorization") == "Bearer env-key"
    assert json.loads(request.data.decode("utf-8"))["model"] == "env-model"


@pytest.mark.parametrize("bad_key", [None, "", "   "])
def test_openai_dreamer_missing_api_key_raises_without_network(bad_key: str | None) -> None:
    dreamer = OpenAICompatibleDreamer(model="gpt-test", api_key=bad_key)
    with mock.patch("urllib.request.urlopen") as urlopen:
        with pytest.raises(DreamerError, match="API key"):
            dreamer.complete_json("audit", {})
    urlopen.assert_not_called()


@pytest.mark.parametrize("bad_model", [None, "", "   "])
def test_openai_dreamer_missing_model_raises_without_network(bad_model: str | None) -> None:
    dreamer = OpenAICompatibleDreamer(model=bad_model, api_key="sk-test")
    with mock.patch("urllib.request.urlopen") as urlopen:
        with pytest.raises(DreamerError, match="model"):
            dreamer.complete_json("audit", {})
    urlopen.assert_not_called()


def test_openai_dreamer_supports_content_part_lists() -> None:
    envelope = json.dumps(
        {
            "choices": [
                {
                    "message": {
                        "content": [
                            {"type": "text", "text": '{"memory_md": '},
                            {"type": "text", "text": '"# Memory Index\\n", "promoted": []}'},
                        ]
                    }
                }
            ]
        }
    )
    dreamer = OpenAICompatibleDreamer(model="m", api_key="k")
    with mock.patch("urllib.request.urlopen", return_value=FakeHTTPResponse(envelope)):
        assert dreamer.complete_json("curate", {}) == {
            "memory_md": "# Memory Index\n",
            "promoted": [],
        }


def test_openai_dreamer_http_error_raises_dreamer_error_without_leaking_key() -> None:
    dreamer = OpenAICompatibleDreamer(
        model="gpt-test", base_url="https://api.example.com/v1", api_key="sk-secret"
    )
    error = urllib.error.HTTPError(
        url="https://api.example.com/v1/chat/completions",
        code=429,
        msg="Too Many Requests",
        hdrs=None,  # type: ignore[arg-type]
        fp=io.BytesIO(b'{"error": {"message": "rate limit exceeded"}}'),
    )
    with mock.patch("urllib.request.urlopen", side_effect=error):
        with pytest.raises(DreamerError, match="429") as exc_info:
            dreamer.complete_json("audit", {})
    assert "rate limit exceeded" in str(exc_info.value)
    assert "sk-secret" not in str(exc_info.value)


def test_openai_dreamer_http_status_on_mocked_response_raises() -> None:
    dreamer = OpenAICompatibleDreamer(model="m", api_key="k")
    response = FakeHTTPResponse("internal error", status=500)
    with mock.patch("urllib.request.urlopen", return_value=response):
        with pytest.raises(DreamerError, match="500"):
            dreamer.complete_json("audit", {})


@pytest.mark.parametrize(
    ("side_effect", "match"),
    [
        (urllib.error.URLError("connection refused"), "connection refused"),
        (TimeoutError("timed out"), "timed out"),
        (OSError("network down"), "network down"),
    ],
)
def test_openai_dreamer_network_errors_raise_dreamer_error(
    side_effect: BaseException, match: str
) -> None:
    dreamer = OpenAICompatibleDreamer(model="m", api_key="k", timeout=3)
    with mock.patch("urllib.request.urlopen", side_effect=side_effect):
        with pytest.raises(DreamerError, match=match):
            dreamer.complete_json("audit", {})


@pytest.mark.parametrize(
    ("payload", "match"),
    [
        ("not json", "not valid JSON"),
        ("[]", "JSON object"),
        ('{"choices": []}', "choices"),
        ('{"choices": [{"message": {}}]}', "content"),
        ('{"error": {"message": "bad model"}}', "bad model"),
        (openai_envelope("not json from model"), "JSON object"),
        (openai_envelope("[1, 2]"), "JSON object"),
    ],
)
def test_openai_dreamer_rejects_malformed_api_responses(payload: str, match: str) -> None:
    dreamer = OpenAICompatibleDreamer(model="m", api_key="k")
    with mock.patch("urllib.request.urlopen", return_value=FakeHTTPResponse(payload)):
        with pytest.raises(DreamerError, match=match):
            dreamer.complete_json("audit", {})


@pytest.mark.parametrize("bad_timeout", [0, -1, True, "60"])
def test_openai_dreamer_rejects_invalid_timeout(bad_timeout: object) -> None:
    with pytest.raises(ValueError, match="timeout"):
        OpenAICompatibleDreamer(model="m", api_key="k", timeout=bad_timeout)  # type: ignore[arg-type]


# --- CLIDreamer ---


def test_cli_dreamer_defaults_to_kimi_and_parses_stdout() -> None:
    dreamer = CLIDreamer()
    completed = subprocess.CompletedProcess(
        args=[],
        returncode=0,
        stdout='```json\n{"corrections": [{"note_id": "n1", "new_body": "west"}]}\n```',
        stderr="",
    )
    with mock.patch("subprocess.run", return_value=completed) as run:
        result = dreamer.complete_json("audit", {"notes": [{"id": "n1", "body": "east"}]})

    assert result == {"corrections": [{"note_id": "n1", "new_body": "west"}]}
    run.assert_called_once()
    argv = run.call_args.args[0]
    assert argv[0] == "kimi"
    assert argv[1] == "-p"
    assert "audit" in argv[2]
    assert "east" in argv[2]
    assert run.call_args.kwargs["capture_output"] is True
    assert run.call_args.kwargs["timeout"] == 300
    assert run.call_args.kwargs["check"] is False
    assert run.call_args.kwargs["stdin"] == subprocess.DEVNULL


@pytest.mark.parametrize("provider", ["kimi", "claude"])
def test_cli_dreamer_provider_commands(provider: str) -> None:
    dreamer = create_dreamer(provider)
    assert isinstance(dreamer, CLIDreamer)
    completed = subprocess.CompletedProcess(
        args=[], returncode=0, stdout='{"pages": []}', stderr=""
    )
    with mock.patch("subprocess.run", return_value=completed) as run:
        assert dreamer.complete_json("consolidate", {}) == {"pages": []}
    argv = run.call_args.args[0]
    assert argv[:2] == [provider, "-p"]


def test_cli_dreamer_places_custom_command_flags_before_prompt_flag() -> None:
    command = ["kimi", "--agent-file", "dreamer.md"]
    dreamer = CLIDreamer(command=command, timeout=45)
    command.append("--mutated")
    completed = subprocess.CompletedProcess(
        args=[], returncode=0, stdout='{"corrections": []}', stderr=""
    )
    with mock.patch("subprocess.run", return_value=completed) as run:
        dreamer.complete_json("audit", {})

    argv = run.call_args.args[0]
    assert argv[:4] == ["kimi", "--agent-file", "dreamer.md", "-p"]
    assert "--mutated" not in argv
    assert run.call_args.kwargs["timeout"] == 45


def test_cli_dreamer_nonzero_exit_raises_with_stderr() -> None:
    dreamer = CLIDreamer(command=["claude"])
    completed = subprocess.CompletedProcess(
        args=[], returncode=2, stdout="", stderr="authentication failed"
    )
    with mock.patch("subprocess.run", return_value=completed):
        with pytest.raises(DreamerError, match="code 2") as exc_info:
            dreamer.complete_json("audit", {})
    assert "authentication failed" in str(exc_info.value)


def test_cli_dreamer_timeout_and_missing_binary_raise_dreamer_error() -> None:
    dreamer = CLIDreamer(timeout=5)
    timeout_exc = subprocess.TimeoutExpired(cmd=["kimi"], timeout=5)
    with mock.patch("subprocess.run", side_effect=timeout_exc):
        with pytest.raises(DreamerError, match="timed out"):
            dreamer.complete_json("audit", {})

    with mock.patch("subprocess.run", side_effect=FileNotFoundError("kimi")):
        with pytest.raises(DreamerError, match="not found"):
            dreamer.complete_json("audit", {})


@pytest.mark.parametrize("stdout", ["", "plain text without json", "[1, 2, 3]", "{broken"])
def test_cli_dreamer_rejects_invalid_stdout(stdout: str) -> None:
    dreamer = CLIDreamer()
    completed = subprocess.CompletedProcess(args=[], returncode=0, stdout=stdout, stderr="")
    with mock.patch("subprocess.run", return_value=completed):
        with pytest.raises(DreamerError, match="invalid JSON"):
            dreamer.complete_json("audit", {})


@pytest.mark.parametrize("bad_command", ["kimi", [], ["kimi", ""], [123], ("kimi",)])
def test_cli_dreamer_rejects_invalid_command(bad_command: object) -> None:
    with pytest.raises(ValueError, match="command"):
        CLIDreamer(command=bad_command)  # type: ignore[arg-type]


@pytest.mark.parametrize("bad_timeout", [0, -5, False, "300"])
def test_cli_dreamer_rejects_invalid_timeout(bad_timeout: object) -> None:
    with pytest.raises(ValueError, match="timeout"):
        CLIDreamer(timeout=bad_timeout)  # type: ignore[arg-type]
