from __future__ import annotations

import ast
import hashlib
import json
import sys
from datetime import datetime, timedelta
from pathlib import Path

import pytest

import mem
from mem import (
    GENESIS_HASH,
    DreamRun,
    MemConfig,
    MemoryNote,
    SearchResult,
    TranscriptEvent,
    WikiPage,
    estimate_tokens,
    is_valid_slug,
    now_iso,
    validate_slug,
)


def make_event(**overrides: object) -> TranscriptEvent:
    kwargs: dict[str, object] = {
        "id": "evt_000001",
        "session_id": "sess-1",
        "seq": 1,
        "role": "user",
        "kind": "message",
        "content": "你好，Mt. Moon",
        "prev_hash": GENESIS_HASH,
        "timestamp": "2026-12-03T08:00:00.000000Z",
        "metadata": {},
    }
    kwargs.update(overrides)
    if "hash" not in overrides:
        canonical = json.dumps(kwargs, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
        kwargs["hash"] = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    return TranscriptEvent(**kwargs)  # type: ignore[arg-type]


def test_memconfig_defaults_and_round_trip() -> None:
    config = MemConfig()
    assert config.max_context_lines == 200
    assert config.max_context_bytes == 25600
    assert config.prompt_profile == "minimal"
    assert config.borges_ratio_warn == 0.8

    payload = config.to_dict()
    assert json.loads(json.dumps(payload)) == payload
    assert MemConfig.from_dict(payload) == config
    assert MemConfig.from_dict({}) == config
    assert MemConfig.from_dict({"prompt_profile": "guided"}).prompt_profile == "guided"


@pytest.mark.parametrize(
    ("field_name", "bad_value"),
    [
        ("max_context_lines", 0),
        ("max_context_lines", -1),
        ("max_context_lines", True),
        ("max_context_lines", 10.5),
        ("max_context_lines", "200"),
        ("max_context_bytes", 0),
        ("max_context_bytes", -256),
        ("max_context_bytes", False),
        ("prompt_profile", "verbose"),
        ("prompt_profile", "MINIMAL"),
        ("prompt_profile", ""),
        ("prompt_profile", None),
        ("borges_ratio_warn", 0),
        ("borges_ratio_warn", -0.1),
        ("borges_ratio_warn", float("nan")),
        ("borges_ratio_warn", float("inf")),
        ("borges_ratio_warn", True),
        ("borges_ratio_warn", "0.8"),
    ],
)
def test_memconfig_rejects_invalid_values(field_name: str, bad_value: object) -> None:
    with pytest.raises(ValueError):
        MemConfig(**{field_name: bad_value})  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        MemConfig.from_dict({field_name: bad_value})


def test_memconfig_rejects_unknown_fields() -> None:
    with pytest.raises(ValueError, match="Unknown MemConfig fields"):
        MemConfig.from_dict({"max_context_line": 100})


def test_now_iso_is_utc_with_z_suffix_and_high_resolution() -> None:
    first = now_iso()
    second = now_iso()
    assert first.endswith("Z")
    assert "+00:00" not in first
    parsed = datetime.fromisoformat(first)
    assert parsed.utcoffset() == timedelta(0)
    assert first != second


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("", 0),
        ("   \n\t\r  ", 0),
        ("\u3000", 0),
        ("a", 1),
        ("abcd", 1),
        ("abcde", 2),
        ("a" * 8, 2),
        ("a" * 9, 3),
        ("hello world", 4),
        ("Hello, world!", 6),
        ("foo_bar123", 3),
        ("foo_bar123!", 4),
        ("你", 1),
        ("你好世界", 4),
        ("你好，世界！", 6),
        ("Hello 世界!", 5),
        ("使用 Python 3.12 编程", 9),
        ("🚀", 1),
        ("a🚀b", 3),
    ],
)
def test_estimate_tokens(text: str, expected: int) -> None:
    assert estimate_tokens(text) == expected


def test_estimate_tokens_rejects_non_string() -> None:
    with pytest.raises(ValueError):
        estimate_tokens(None)  # type: ignore[arg-type]


def test_transcript_event_round_trip_and_hash_chain() -> None:
    event = make_event(metadata={"source": "demo", "n": 1})
    assert event.verify_hash() is True

    payload = event.to_dict()
    assert json.loads(json.dumps(payload, ensure_ascii=False)) == payload
    restored = TranscriptEvent.from_dict(payload)
    assert restored == event
    assert restored.compute_hash() == event.hash

    expected_canonical = json.dumps(
        event.hash_payload(), sort_keys=True, separators=(",", ":"), ensure_ascii=False
    )
    assert event.hash == hashlib.sha256(expected_canonical.encode("utf-8")).hexdigest()

    event.content = "tampered"
    assert event.verify_hash() is False

    next_event = make_event(id="evt_000002", seq=2, prev_hash=event.hash, role="assistant")
    assert next_event.prev_hash == event.hash


@pytest.mark.parametrize(
    ("overrides", "match"),
    [
        ({"role": "admin"}, "Invalid role"),
        ({"kind": "unknown"}, "Invalid kind"),
        ({"seq": 0}, "seq"),
        ({"seq": -1}, "seq"),
        ({"seq": True}, "seq"),
        ({"session_id": "../escape"}, "session_id"),
        ({"session_id": "a/b"}, "session_id"),
        ({"id": ""}, "id"),
        ({"prev_hash": "xyz"}, "prev_hash"),
        ({"hash": "A" * 64}, "hash"),
        ({"metadata": ["not", "a", "dict"]}, "metadata"),
    ],
)
def test_transcript_event_validation(overrides: dict[str, object], match: str) -> None:
    with pytest.raises(ValueError, match=match):
        make_event(**overrides)


def test_transcript_event_from_dict_rejects_missing_and_unknown_keys() -> None:
    payload = make_event().to_dict()
    del payload["hash"]
    with pytest.raises(ValueError, match="missing required fields"):
        TranscriptEvent.from_dict(payload)

    payload = make_event().to_dict()
    payload["extra"] = 1
    with pytest.raises(ValueError, match="unknown fields"):
        TranscriptEvent.from_dict(payload)


def test_memory_note_defaults_round_trip_and_defensive_copies() -> None:
    note = MemoryNote(
        id="note-20261203-abcdef",
        session_id="sess-1",
        body="从月见山西侧入口离开宝可梦中心",
        tags=["pokemon", "路线"],
        source_events=["sess-1:evt_000001"],
    )
    assert note.status == "unverified"
    assert note.use_count == 0

    payload = note.to_dict()
    assert json.loads(json.dumps(payload, ensure_ascii=False)) == payload
    restored = MemoryNote.from_dict(payload)
    assert restored == note

    payload["tags"].append("mutated")
    assert note.tags == ["pokemon", "路线"]
    restored.tags.append("local-only")
    assert note.tags == ["pokemon", "路线"]

    verified = MemoryNote.from_dict({**note.to_dict(), "status": "verified", "use_count": 3})
    assert verified.status == "verified"
    assert verified.use_count == 3


@pytest.mark.parametrize(
    ("overrides", "match"),
    [
        ({"status": "draft"}, "Invalid note status"),
        ({"body": "   \n "}, "body"),
        ({"use_count": -1}, "use_count"),
        ({"use_count": True}, "use_count"),
        ({"id": ".."}, "id"),
        ({"id": "a\\b"}, "id"),
        ({"tags": ["ok", ""]}, "tags"),
        ({"source_events": "sess-1:evt_000001"}, "source_events"),
    ],
)
def test_memory_note_validation(overrides: dict[str, object], match: str) -> None:
    kwargs: dict[str, object] = {
        "id": "note-20261203-abcdef",
        "session_id": "sess-1",
        "body": "rule",
    }
    kwargs.update(overrides)
    with pytest.raises(ValueError, match=match):
        MemoryNote(**kwargs)  # type: ignore[arg-type]


@pytest.mark.parametrize("slug", ["a", "0", "mt-moon", "pokemon-red-101", "a-1-b"])
def test_wiki_page_valid_slugs_and_round_trip(slug: str) -> None:
    assert is_valid_slug(slug) is True
    assert validate_slug(slug) == slug
    page = WikiPage(
        slug=slug,
        title="Mt. Moon Route",
        body="Walk out of the PokeCenter heading west. See [[pokemon-center]].",
        source_notes=["note-20261203-abcdef"],
        source_events=["sess-1:evt_000001"],
    )
    payload = page.to_dict()
    assert json.loads(json.dumps(payload)) == payload
    assert WikiPage.from_dict(payload) == page


@pytest.mark.parametrize(
    "slug",
    ["", "A", "Mt-Moon", "foo_bar", "-foo", "..", "../x", "foo\n", "中文", "foo.bar"],
)
def test_wiki_page_rejects_invalid_slugs(slug: str) -> None:
    assert is_valid_slug(slug) is False
    with pytest.raises(ValueError, match="slug"):
        WikiPage(slug=slug, title="Title", body="body")


def test_search_result_round_trip_and_validation() -> None:
    result = SearchResult(
        doc_id="wiki:mt-moon",
        layer="wiki",
        title="Mt. Moon",
        snippet="west entrance",
        score=2,
        source_events=["sess-1:evt_000001"],
    )
    assert isinstance(result.score, float)
    assert SearchResult.from_dict(json.loads(json.dumps(result.to_dict()))) == result

    with pytest.raises(ValueError, match="layer"):
        SearchResult(doc_id="x", layer="transcripts", title="t", snippet="s", score=1.0)
    for bad_score in (-0.1, float("nan"), float("inf"), True, "1.0"):
        with pytest.raises(ValueError, match="score"):
            SearchResult(doc_id="x", layer="note", title="t", snippet="s", score=bad_score)  # type: ignore[arg-type]


def test_dream_run_round_trip_and_validation() -> None:
    run = DreamRun(
        run_id="run-20261203-001",
        status="completed",
        finished_at=now_iso(),
        stages=[{"name": "audit", "corrected": 1}],
        counts={"notes": 2, "wiki_pages": 1},
        before_memory_md="# Memory Index\n",
        after_memory_md="# Memory Index\n- [[mt-moon]]\n",
        bloat_check={
            "wiki_chars": 120,
            "source_chars": 500,
            "ratio": 0.24,
            "borges_warning": False,
        },
        snapshot_id="run-20261203-001",
        actions=[{"op": "upsert_wiki", "slug": "mt-moon"}],
    )
    payload = run.to_dict()
    assert json.loads(json.dumps(payload)) == payload
    assert DreamRun.from_dict(payload) == run

    rolled_back = DreamRun.from_dict(
        {**payload, "status": "rolled_back", "rolled_back_at": now_iso()}
    )
    assert rolled_back.status == "rolled_back"

    with pytest.raises(ValueError, match="status"):
        DreamRun(run_id="run-1", status="ok")
    with pytest.raises(ValueError, match="run_id"):
        DreamRun(run_id="../run-1")
    with pytest.raises(ValueError, match="counts"):
        DreamRun(run_id="run-1", counts={"notes": True})  # type: ignore[dict-item]
    with pytest.raises(ValueError, match="stages"):
        DreamRun(run_id="run-1", stages=["audit"])  # type: ignore[list-item]


def test_public_package_exports() -> None:
    assert mem.__version__ == "0.1.0"
    for name in mem.__all__:
        assert hasattr(mem, name)


def test_runtime_modules_import_only_stdlib() -> None:
    package_dir = Path(mem.__file__).resolve().parent
    allowed = sys.stdlib_module_names | {"mem", "__future__"}
    for module_path in package_dir.rglob("*.py"):
        tree = ast.parse(module_path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                names = [alias.name.split(".")[0] for alias in node.names]
            elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                names = [node.module.split(".")[0]]
            else:
                continue
            for name in names:
                assert name in allowed, f"{module_path.name} imports non-stdlib module {name!r}"
