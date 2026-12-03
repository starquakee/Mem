from __future__ import annotations

from pathlib import Path

import pytest

from mem.capture import SessionCapture
from mem.config import MemConfig
from mem.context import BudgetUsage, ContextManager
from mem.models import estimate_tokens
from mem.notes import NoteStore
from mem.prompts import GUIDED_PROMPT, MINIMAL_PROMPT, get_prompt_profile
from mem.store import MemStore, atomic_write_text
from mem.transcripts import TranscriptStore


def make_capture(root: Path) -> SessionCapture:
    return SessionCapture(MemStore(root))


def test_minimal_profile_covers_salience_without_rigid_templates() -> None:
    prompt = get_prompt_profile("minimal")

    assert prompt == MINIMAL_PROMPT
    lowered = prompt.lower()
    for expected in (
        "reusable rules",
        "verified facts",
        "provenance",
        "user preferences",
        "pitfalls",
        "volatile",
        "screen",
        "no rigid template",
    ):
        assert expected in lowered


def test_guided_profile_adds_read_and_verify_scaffolding() -> None:
    prompt = get_prompt_profile("guided")

    assert prompt == GUIDED_PROMPT
    assert prompt.startswith(MINIMAL_PROMPT)
    assert len(prompt) > len(MINIMAL_PROMPT)
    lowered = prompt.lower()
    for expected in (
        "read memory first",
        "before acting",
        "state hypotheses",
        "test hypotheses",
        "`verified`",
        "`unverified`",
    ):
        assert expected in lowered


@pytest.mark.parametrize("profile", ["minimal", "guided"])
def test_neither_profile_restricts_notes_to_failures_only(profile: str) -> None:
    lowered = get_prompt_profile(profile).lower()

    for forbidden in ("only failures", "failures only", "only record failures"):
        assert forbidden not in lowered


@pytest.mark.parametrize("bad_profile", ["", "default", "MINIMAL", None, 1, ["minimal"]])
def test_get_prompt_profile_rejects_unknown_or_invalid_profile(bad_profile: object) -> None:
    with pytest.raises(ValueError, match="prompt profile"):
        get_prompt_profile(bad_profile)  # type: ignore[arg-type]


def test_session_start_defaults_to_configured_profile(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    capture = SessionCapture(store)

    bundle = capture.session_start()
    assert set(bundle) == {"memory_md", "prompt", "budget", "warnings"}
    assert bundle["prompt"] == MINIMAL_PROMPT
    assert bundle["memory_md"] == "# Memory Index\n"
    assert bundle["warnings"] == []
    budget = bundle["budget"]
    assert isinstance(budget, BudgetUsage)
    assert budget.within_budget is True
    assert budget.lines == 1
    assert budget.bytes == len(b"# Memory Index\n")

    config = store.read_config()
    config.prompt_profile = "guided"
    store.write_config(config)

    guided_bundle = capture.session_start()
    assert guided_bundle["prompt"] == GUIDED_PROMPT


def test_session_start_explicit_profile_overrides_config(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    store.write_config(MemConfig(prompt_profile="guided"))
    capture = SessionCapture(store)

    bundle = capture.session_start(profile="minimal")

    assert bundle["prompt"] == MINIMAL_PROMPT


def test_session_start_rejects_invalid_profile(tmp_path: Path) -> None:
    capture = make_capture(tmp_path)

    with pytest.raises(ValueError, match="prompt profile"):
        capture.session_start(profile="unknown")


def test_session_start_within_exact_budget_returns_verbatim_memory(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    capture = SessionCapture(store)
    text = "".join(f"line {i}\n" for i in range(199)) + "x" * 128
    ContextManager(store).write(text)
    expected_usage = ContextManager(store).measure(text)

    bundle = capture.session_start()

    assert bundle["memory_md"] == text
    assert bundle["warnings"] == []
    assert bundle["budget"] == expected_usage
    assert bundle["budget"].within_budget is True


def test_session_start_over_line_budget_warns_and_omits_memory(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    capture = SessionCapture(store)
    config = store.read_config()
    over_budget = "".join(f"line {i}\n" for i in range(config.max_context_lines + 5))
    atomic_write_text(store.memory_path, over_budget)

    bundle = capture.session_start()

    assert bundle["memory_md"] == ""
    assert len(bundle["warnings"]) == 1
    assert "MEMORY.md" in bundle["warnings"][0]
    assert "lines" in bundle["warnings"][0]
    budget = bundle["budget"]
    assert budget.within_lines is False
    assert budget.within_bytes is True
    assert budget.within_budget is False
    assert budget.lines == config.max_context_lines + 5
    assert store.memory_path.read_text(encoding="utf-8") == over_budget


def test_session_start_over_byte_budget_with_multibyte_utf8_warns_and_omits(
    tmp_path: Path,
) -> None:
    store = MemStore(tmp_path)
    store.write_config(MemConfig(max_context_lines=10, max_context_bytes=12))
    capture = SessionCapture(store)
    over_budget = "你好世界\n"
    atomic_write_text(store.memory_path, over_budget)

    bundle = capture.session_start()

    assert bundle["memory_md"] == ""
    assert len(bundle["warnings"]) == 1
    assert "bytes" in bundle["warnings"][0]
    budget = bundle["budget"]
    assert budget.bytes == len(over_budget.encode("utf-8"))
    assert budget.estimated_tokens == estimate_tokens(over_budget)
    assert budget.within_lines is True
    assert budget.within_bytes is False
    assert budget.within_budget is False
    assert store.memory_path.read_text(encoding="utf-8") == over_budget


def test_record_event_appends_to_transcript_with_metadata(tmp_path: Path) -> None:
    capture = make_capture(tmp_path)

    first = capture.record_event("sess-1", "user", "message", "Hello")
    second = capture.record_event(
        "sess-1",
        "assistant",
        "tool_call",
        "search(query='mt moon')",
        metadata={"tool": "search"},
    )

    assert first.id == "evt_000001"
    assert second.id == "evt_000002"
    assert second.prev_hash == first.hash
    assert second.metadata == {"tool": "search"}
    assert first.metadata == {}
    transcripts = TranscriptStore(capture.store)
    assert [event.content for event in transcripts.read_session("sess-1")] == [
        "Hello",
        "search(query='mt moon')",
    ]
    assert transcripts.verify_chain("sess-1") is True


@pytest.mark.parametrize(
    ("session_id", "role", "kind"),
    [
        ("../escape", "user", "message"),
        ("sess-1", "invalid-role", "message"),
        ("sess-1", "user", "invalid-kind"),
    ],
)
def test_record_event_rejects_invalid_arguments(
    tmp_path: Path, session_id: str, role: str, kind: str
) -> None:
    capture = make_capture(tmp_path)

    with pytest.raises(ValueError):
        capture.record_event(session_id, role, kind, "content")

    assert TranscriptStore(capture.store).list_sessions() == []


def test_record_note_defaults_to_unverified_and_supports_verified(tmp_path: Path) -> None:
    capture = make_capture(tmp_path)
    event = capture.record_event("sess-1", "assistant", "message", "Observed build command")
    ref = f"{event.session_id}:{event.id}"

    unverified = capture.record_note(
        "Project uses `uv run pytest`",
        "sess-1",
        source_events=[ref],
        tags=["testing", "python"],
    )
    verified = capture.record_note(
        "User prefers concise answers",
        "sess-1",
        tags=["preference"],
        verified=True,
    )

    assert unverified.status == "unverified"
    assert unverified.source_events == [ref]
    assert unverified.tags == ["testing", "python"]
    assert verified.status == "verified"
    assert verified.source_events == []
    assert verified.tags == ["preference"]
    stored = NoteStore(capture.store)
    assert stored.get(unverified.id) == unverified
    assert stored.get(verified.id) == verified


@pytest.mark.parametrize("bad_verified", ["yes", 1, 0, None])
def test_record_note_rejects_non_bool_verified(tmp_path: Path, bad_verified: object) -> None:
    capture = make_capture(tmp_path)

    with pytest.raises(ValueError, match="verified"):
        capture.record_note("Some rule", "sess-1", verified=bad_verified)  # type: ignore[arg-type]

    assert NoteStore(capture.store).list() == []


def test_record_note_rejects_empty_body(tmp_path: Path) -> None:
    capture = make_capture(tmp_path)

    with pytest.raises(ValueError, match="body"):
        capture.record_note("   \n", "sess-1")


def test_record_feedback_correct_marks_cited_notes_verified(tmp_path: Path) -> None:
    capture = make_capture(tmp_path)
    first = capture.record_note("Rule A", "sess-1")
    second = capture.record_note("Rule B", "sess-1", verified=False)
    untouched = capture.record_note("Rule C", "sess-1")

    event = capture.record_feedback(
        "sess-1",
        "Both Rule A and Rule B worked as expected.",
        correct=True,
        note_ids=[first.id, second.id],
    )

    assert event.kind == "feedback"
    assert event.role == "user"
    assert event.content == "Both Rule A and Rule B worked as expected."
    assert event.metadata == {"correct": True, "note_ids": [first.id, second.id]}

    notes = NoteStore(capture.store)
    ref = f"{event.session_id}:{event.id}"
    updated_first = notes.get(first.id)
    updated_second = notes.get(second.id)
    assert updated_first.status == "verified"
    assert updated_second.status == "verified"
    assert updated_first.source_events == [ref]
    assert updated_second.source_events == [ref]
    assert notes.get(untouched.id).status == "unverified"


def test_record_feedback_incorrect_marks_cited_notes_stale(tmp_path: Path) -> None:
    capture = make_capture(tmp_path)
    note = capture.record_note("PokeCenter is east of Mt. Moon", "sess-1", verified=True)

    event = capture.record_feedback(
        "sess-1",
        "Correction: PokeCenter is west of Mt. Moon, not east.",
        correct=False,
        note_ids=[note.id],
    )

    notes = NoteStore(capture.store)
    updated = notes.get(note.id)
    ref = f"{event.session_id}:{event.id}"
    assert updated.status == "stale"
    assert updated.source_events == [ref]
    assert event.metadata == {"correct": False, "note_ids": [note.id]}


def test_record_feedback_supports_repeated_transitions_without_duplicate_citations(
    tmp_path: Path,
) -> None:
    capture = make_capture(tmp_path)
    note = capture.record_note("Hypothesis", "sess-1")
    notes = NoteStore(capture.store)

    first_event = capture.record_feedback(
        "sess-1", "Confirmed", correct=True, note_ids=[note.id, note.id]
    )
    assert notes.get(note.id).status == "verified"
    assert notes.get(note.id).source_events == [f"sess-1:{first_event.id}"]

    second_event = capture.record_feedback(
        "sess-1", "Actually confirmed again", correct=True, note_ids=[note.id]
    )
    assert notes.get(note.id).source_events == [
        f"sess-1:{first_event.id}",
        f"sess-1:{second_event.id}",
    ]

    third_event = capture.record_feedback(
        "sess-1", "Contradicted by new evidence", correct=False, note_ids=[note.id]
    )
    updated = notes.get(note.id)
    assert updated.status == "stale"
    assert updated.source_events == [
        f"sess-1:{first_event.id}",
        f"sess-1:{second_event.id}",
        f"sess-1:{third_event.id}",
    ]


def test_record_feedback_without_note_ids_only_logs_event(tmp_path: Path) -> None:
    capture = make_capture(tmp_path)

    event = capture.record_feedback("sess-1", "General grading feedback", correct=True)

    assert event.metadata == {"correct": True, "note_ids": []}
    assert len(TranscriptStore(capture.store).read_session("sess-1")) == 1


def test_record_feedback_missing_note_leaves_transcripts_and_notes_untouched(
    tmp_path: Path,
) -> None:
    capture = make_capture(tmp_path)
    existing = capture.record_note("Existing rule", "sess-1")

    with pytest.raises(KeyError):
        capture.record_feedback(
            "sess-1",
            "Feedback citing a missing note",
            correct=True,
            note_ids=[existing.id, "note-20261203-deadbe"],
        )

    assert NoteStore(capture.store).get(existing.id).status == "unverified"
    assert TranscriptStore(capture.store).read_session("sess-1") == []


@pytest.mark.parametrize(
    ("kwargs", "match"),
    [
        ({"correct": "yes"}, "correct"),
        ({"correct": 1}, "correct"),
        ({"correct": True, "note_ids": "not-a-list"}, "note_ids"),
        ({"correct": True, "note_ids": ["ok", 123]}, "note_ids"),
    ],
)
def test_record_feedback_rejects_invalid_arguments_before_writing(
    tmp_path: Path, kwargs: dict[str, object], match: str
) -> None:
    capture = make_capture(tmp_path)
    note = capture.record_note("Existing rule", "sess-1")

    with pytest.raises(ValueError, match=match):
        capture.record_feedback("sess-1", "Feedback", **kwargs)  # type: ignore[arg-type]

    assert NoteStore(capture.store).get(note.id).status == "unverified"
    assert TranscriptStore(capture.store).read_session("sess-1") == []


def test_online_capture_workflow_end_to_end(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    store.write_config(MemConfig(prompt_profile="guided"))
    capture = SessionCapture(store)

    start = capture.session_start()
    assert start["prompt"] == GUIDED_PROMPT

    event = capture.record_event("sess-1", "tool", "tool_result", "Tests pass with pytest -q")
    note = capture.record_note(
        "Run tests with `uv run pytest -q`",
        "sess-1",
        source_events=[f"{event.session_id}:{event.id}"],
        tags=["testing"],
    )
    capture.record_feedback("sess-1", "Correct, that is the test command.", True, [note.id])

    curated = "# Memory Index\n\n- Run tests with `uv run pytest -q` (verified)\n"
    ContextManager(store).write(curated)
    next_start = capture.session_start()

    assert next_start["memory_md"] == curated
    assert next_start["warnings"] == []
    assert NoteStore(store).get(note.id).status == "verified"
    assert TranscriptStore(store).verify_chain("sess-1") is True
