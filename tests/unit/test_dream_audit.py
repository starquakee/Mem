from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from mem.dream_audit import (
    ACTIVE_STATUSES,
    AuditResult,
    AuditValidationError,
    audit_notes,
    deterministic_audit,
)
from mem.llm import ScriptedDreamer
from mem.notes import NoteStore
from mem.store import MemStore
from mem.transcripts import TranscriptStore


def make_stores(root: Path) -> tuple[MemStore, TranscriptStore, NoteStore]:
    store = MemStore(root)
    return store, TranscriptStore(store), NoteStore(store)


def valid_correction(note_id: str, evidence_event: str, **overrides: Any) -> dict[str, Any]:
    entry: dict[str, Any] = {
        "note_id": note_id,
        "new_body": "PokeCenter is on the west side",
        "new_status": "verified",
        "reason": "Transcript ground truth",
        "evidence_event": evidence_event,
    }
    entry.update(overrides)
    return entry


def snapshot_notes(notes: NoteStore) -> dict[str, str]:
    return {
        path.name: path.read_text(encoding="utf-8")
        for path in sorted(notes.store.notes_dir.glob("*.md"))
    }


def test_audit_sends_only_active_notes_with_resolved_transcript_events(tmp_path: Path) -> None:
    store, transcripts, notes = make_stores(tmp_path)
    evt1 = transcripts.append(
        "sess-1", "assistant", "message", "Walking out of PokeCenter at the WEST entrance"
    )
    evt2 = transcripts.append(
        "sess-1",
        "tool",
        "tool_result",
        "Bumped into a one-way ledge",
        metadata={"ledge": 1},
    )
    wrong = notes.create(
        "PokeCenter is on the east side",
        "sess-1",
        source_events=[f"sess-1:{evt1.id}", "sess-1:evt_999999", "malformed-ref"],
        tags=["route"],
    )
    confirmed = notes.create(
        "One-way ledge blocks return",
        "sess-1",
        source_events=[f"sess-1:{evt2.id}"],
        status="verified",
    )
    notes.create("Obsolete rumor", "sess-1", status="stale")

    captured: dict[str, Any] = {}

    def handler(payload: dict[str, Any]) -> dict[str, Any]:
        captured.update(payload)
        return {"corrections": []}

    result = audit_notes(store, ScriptedDreamer(handlers={"audit": handler}))

    assert result == AuditResult(checked=2, corrected=0, items=[])
    assert result.to_dict() == {"checked": 2, "corrected": 0, "items": []}
    assert "instructions" in captured
    assert [event["id"] for event in captured["session_events"]["sess-1"]] == [
        evt1.id,
        evt2.id,
    ]
    payload_notes = captured["notes"]
    assert [item["id"] for item in payload_notes] == sorted([wrong.id, confirmed.id])

    by_id = {item["id"]: item for item in payload_notes}
    wrong_payload = by_id[wrong.id]
    assert wrong_payload["body"] == "PokeCenter is on the east side"
    assert wrong_payload["status"] == "unverified"
    assert wrong_payload["tags"] == ["route"]
    assert wrong_payload["source_events"] == [
        f"sess-1:{evt1.id}",
        "sess-1:evt_999999",
        "malformed-ref",
    ]
    resolved = wrong_payload["resolved_events"]
    assert resolved[0]["resolved"] is True
    assert resolved[0]["ref"] == f"sess-1:{evt1.id}"
    assert resolved[0]["content"] == "Walking out of PokeCenter at the WEST entrance"
    assert resolved[0]["metadata"] == {}
    assert resolved[1]["resolved"] is False
    assert resolved[1]["content"] is None
    assert resolved[2]["resolved"] is False

    confirmed_payload = by_id[confirmed.id]
    assert confirmed_payload["status"] == "verified"
    assert confirmed_payload["resolved_events"][0]["metadata"] == {"ledge": 1}


def test_llm_proposed_correction_updates_note_and_appends_evidence(tmp_path: Path) -> None:
    store, transcripts, notes = make_stores(tmp_path)
    evt1 = transcripts.append("sess-1", "assistant", "message", "Guess: PokeCenter is east")
    evt2 = transcripts.append("sess-1", "user", "feedback", "Actually exited at WEST entrance")
    note = notes.create(
        "PokeCenter is on the east side",
        "sess-1",
        source_events=[f"sess-1:{evt1.id}"],
        tags=["route", "mt-moon"],
    )

    def handler(payload: dict[str, Any]) -> dict[str, Any]:
        return {
            "corrections": [
                valid_correction(
                    note.id,
                    f"sess-1:{evt2.id}",
                    reason="User feedback confirms west entrance",
                )
            ]
        }

    result = audit_notes(store, ScriptedDreamer(handlers={"audit": handler}))

    assert result.checked == 1
    assert result.corrected == 1
    assert result.items == [
        {
            "note_id": note.id,
            "old_body": "PokeCenter is on the east side",
            "new_body": "PokeCenter is on the west side",
            "old_status": "unverified",
            "new_status": "verified",
            "reason": "User feedback confirms west entrance",
            "evidence_event": f"sess-1:{evt2.id}",
        }
    ]

    stored = notes.get(note.id)
    assert stored.body == "PokeCenter is on the west side"
    assert stored.status == "verified"
    assert stored.source_events == [f"sess-1:{evt1.id}", f"sess-1:{evt2.id}"]
    assert stored.tags == ["route", "mt-moon"]
    assert stored.use_count == 0
    assert stored.created_at == note.created_at


def test_llm_correction_does_not_duplicate_existing_source_event(tmp_path: Path) -> None:
    store, transcripts, notes = make_stores(tmp_path)
    evt = transcripts.append("sess-1", "user", "message", "West entrance confirmed")
    note = notes.create(
        "PokeCenter is on the east side",
        "sess-1",
        source_events=[f"sess-1:{evt.id}"],
    )

    dreamer = ScriptedDreamer(
        handlers={
            "audit": lambda payload: {
                "corrections": [valid_correction(note.id, f"sess-1:{evt.id}")]
            }
        }
    )
    result = audit_notes(store, dreamer)

    assert result.corrected == 1
    assert notes.get(note.id).source_events == [f"sess-1:{evt.id}"]


@pytest.mark.parametrize("new_status", sorted(ACTIVE_STATUSES | {"stale"}))
def test_llm_correction_accepts_all_valid_statuses(tmp_path: Path, new_status: str) -> None:
    store, transcripts, notes = make_stores(tmp_path)
    evt = transcripts.append("sess-1", "tool", "tool_result", "Observed west entrance")
    note = notes.create("PokeCenter is on the east side", "sess-1", status="verified")

    dreamer = ScriptedDreamer(
        handlers={
            "audit": lambda payload: {
                "corrections": [
                    valid_correction(note.id, f"sess-1:{evt.id}", new_status=new_status)
                ]
            }
        }
    )
    result = audit_notes(store, dreamer)

    assert result.corrected == 1
    assert notes.get(note.id).status == new_status


@pytest.mark.parametrize(
    ("entry_patch", "raw_entry", "expected_code"),
    [
        ({"note_id": "note-20990101-ffffff"}, None, "unknown_note"),
        ({"note_id": "../escape"}, None, "invalid_note_id"),
        ({"note_id": ""}, None, "invalid_note_id"),
        ({"note_id": ["unhashable"]}, None, "invalid_note_id"),
        ({"__stale__": True}, None, "inactive_note"),
        ({"new_body": "   "}, None, "invalid_new_body"),
        ({"new_body": None}, None, "invalid_new_body"),
        ({"new_body": 123}, None, "invalid_new_body"),
        ({"new_status": "confirmed"}, None, "invalid_new_status"),
        ({"new_status": None}, None, "invalid_new_status"),
        ({"new_status": ["verified"]}, None, "invalid_new_status"),
        ({"__omit_reason__": True}, None, "invalid_reason"),
        ({"reason": None}, None, "invalid_reason"),
        ({"reason": 42}, None, "invalid_reason"),
        ({"evidence_event": "no-colon"}, None, "invalid_evidence_event"),
        ({"evidence_event": "sess-1:not-an-event"}, None, "invalid_evidence_event"),
        ({"evidence_event": "sess-1:evt_000000"}, None, "invalid_evidence_event"),
        ({"evidence_event": "../sess:evt_000001"}, None, "invalid_evidence_event"),
        ({"evidence_event": ""}, None, "invalid_evidence_event"),
        ({"evidence_event": None}, None, "invalid_evidence_event"),
        ({"evidence_event": "sess-1:evt_999999"}, None, "unknown_evidence_event"),
        ({}, "duplicate", "duplicate_note"),
        ({}, "not-a-dict", "invalid_entry"),
    ],
)
def test_invalid_correction_entries_raise_structured_error_without_partial_writes(
    tmp_path: Path,
    entry_patch: dict[str, Any],
    raw_entry: str | None,
    expected_code: str,
) -> None:
    store, transcripts, notes = make_stores(tmp_path)
    evt = transcripts.append("sess-1", "user", "message", "West entrance confirmed")
    evidence = f"sess-1:{evt.id}"
    note_a = notes.create("PokeCenter is on the east side", "sess-1", source_events=[evidence])
    note_b = notes.create("Second wrong note: east side", "sess-1", source_events=[evidence])
    stale = notes.create("Archived east side note", "sess-1", status="stale")
    before = snapshot_notes(notes)

    bad_entry = valid_correction(note_a.id, evidence)
    bad_entry.update(entry_patch)
    if entry_patch.get("__stale__"):
        bad_entry["note_id"] = stale.id
    if entry_patch.get("__omit_reason__"):
        bad_entry.pop("reason")

    if raw_entry == "duplicate":
        corrections: list[Any] = [
            valid_correction(note_b.id, evidence),
            bad_entry,
            valid_correction(note_a.id, evidence, new_body="Another body"),
        ]
    elif raw_entry == "not-a-dict":
        corrections = [valid_correction(note_b.id, evidence), "not-a-dict"]
    else:
        corrections = [valid_correction(note_b.id, evidence), bad_entry]

    dreamer = ScriptedDreamer(handlers={"audit": lambda payload: {"corrections": corrections}})

    with pytest.raises(AuditValidationError) as exc_info:
        audit_notes(store, dreamer)

    codes = {error["code"] for error in exc_info.value.errors}
    assert expected_code in codes
    for error in exc_info.value.errors:
        assert set(error) == {"index", "note_id", "field", "code", "message"}
    serialized = json.dumps(exc_info.value.to_dict())
    assert "audit_validation_failed" in serialized

    assert snapshot_notes(notes) == before


def test_multiple_invalid_entries_are_all_reported_without_any_writes(tmp_path: Path) -> None:
    store, transcripts, notes = make_stores(tmp_path)
    evt = transcripts.append("sess-1", "user", "message", "West entrance confirmed")
    evidence = f"sess-1:{evt.id}"
    note_a = notes.create("East claim A", "sess-1")
    note_b = notes.create("East claim B", "sess-1")
    before = snapshot_notes(notes)

    dreamer = ScriptedDreamer(
        handlers={
            "audit": lambda payload: {
                "corrections": [
                    valid_correction(note_a.id, evidence),
                    valid_correction("note-20990101-ffffff", evidence),
                    valid_correction(note_b.id, "sess-1:evt_999999", new_body=""),
                ]
            }
        }
    )

    with pytest.raises(AuditValidationError) as exc_info:
        audit_notes(store, dreamer)

    errors = exc_info.value.errors
    assert {error["code"] for error in errors} == {
        "unknown_note",
        "unknown_evidence_event",
        "invalid_new_body",
    }
    assert snapshot_notes(notes) == before


@pytest.mark.parametrize("bad_corrections", [None, "bad", {}, 123, True])
def test_non_list_corrections_rejected_without_writes(
    tmp_path: Path, bad_corrections: Any
) -> None:
    store, _, notes = make_stores(tmp_path)
    notes.create("PokeCenter is on the east side", "sess-1")
    before = snapshot_notes(notes)
    dreamer = ScriptedDreamer(
        handlers={"audit": lambda payload: {"corrections": bad_corrections}}
    )

    with pytest.raises(AuditValidationError) as exc_info:
        audit_notes(store, dreamer)

    assert exc_info.value.errors[0]["code"] == "invalid_schema"
    assert snapshot_notes(notes) == before


def test_missing_corrections_key_is_treated_as_empty(tmp_path: Path) -> None:
    store, _, notes = make_stores(tmp_path)
    note = notes.create("PokeCenter is on the west side", "sess-1")
    dreamer = ScriptedDreamer(handlers={"audit": lambda payload: {}})

    result = audit_notes(store, dreamer)

    assert result == AuditResult(checked=1, corrected=0, items=[])
    assert notes.get(note.id).body == "PokeCenter is on the west side"


def test_deterministic_scripted_dreamer_repairs_mt_moon_east_west_metadata(
    tmp_path: Path,
) -> None:
    store, transcripts, notes = make_stores(tmp_path)
    evt_exit = transcripts.append(
        "mt-moon-1",
        "assistant",
        "message",
        "Walking out of the PokeCenter at the WEST entrance of Mt. Moon",
    )
    wrong_note = notes.create(
        "PokeCenter is on the east side of Mt. Moon",
        "mt-moon-1",
        source_events=[f"mt-moon-1:{evt_exit.id}"],
        tags=["mt-moon", "route"],
    )
    for attempt in range(1, 4):
        transcripts.append(
            "mt-moon-1",
            "tool",
            "tool_result",
            f"Tried to go back east and hit the one-way ledge ({attempt}/3)",
        )
    evt_truth = transcripts.append(
        "mt-moon-1",
        "system",
        "feedback",
        "Ground truth: the PokeCenter is at the WEST entrance of Mt. Moon",
        metadata={
            "correction": {
                "contains": "east side",
                "replace_with": "west side",
                "reason": "Walked out at the WEST entrance; one-way ledges blocked return",
            }
        },
    )
    truth_ref = f"mt-moon-1:{evt_truth.id}"

    dreamer = ScriptedDreamer()
    assert dreamer.has_custom_handler("audit") is False

    result = audit_notes(store, dreamer)

    assert result.checked == 1
    assert result.corrected == 1
    assert result.items[0]["note_id"] == wrong_note.id
    assert result.items[0]["old_body"] == "PokeCenter is on the east side of Mt. Moon"
    assert result.items[0]["new_body"] == "PokeCenter is on the west side of Mt. Moon"
    assert result.items[0]["new_status"] == "verified"
    assert result.items[0]["evidence_event"] == truth_ref
    assert result.items[0]["reason"] == (
        "Walked out at the WEST entrance; one-way ledges blocked return"
    )

    repaired = notes.get(wrong_note.id)
    assert repaired.body == "PokeCenter is on the west side of Mt. Moon"
    assert "east side" not in repaired.body
    assert repaired.status == "verified"
    assert repaired.source_events == [f"mt-moon-1:{evt_exit.id}", truth_ref]

    second_pass = audit_notes(store, dreamer)
    assert second_pass == AuditResult(checked=1, corrected=0, items=[])


@pytest.mark.parametrize(
    ("content", "original_body", "expected_body"),
    [
        (
            "Correction: east side -> west side",
            "PokeCenter is on the east side.",
            "PokeCenter is on the west side.",
        ),
        (
            "Correction: PokeCenter is on the east side -> PokeCenter is on the west side",
            "PokeCenter is on the east side",
            "PokeCenter is on the west side",
        ),
        (
            'Checked the map. correction: "east side" -> "west side".',
            "PokeCenter is on the east side.",
            "PokeCenter is on the west side.",
        ),
        (
            "Correction: East Side -> west side",
            "PokeCenter is on the east side",
            "PokeCenter is on the west side",
        ),
        (
            "Correction: `east entrance` -> `west entrance`",
            "Use the east entrance of Mt. Moon",
            "Use the west entrance of Mt. Moon",
        ),
    ],
)
def test_deterministic_scripted_dreamer_repairs_explicit_correction_text(
    tmp_path: Path,
    content: str,
    original_body: str,
    expected_body: str,
) -> None:
    store, transcripts, notes = make_stores(tmp_path)
    evt = transcripts.append("sess-1", "system", "feedback", content)
    note = notes.create(original_body, "sess-1", source_events=[f"sess-1:{evt.id}"])

    result = audit_notes(store, ScriptedDreamer())

    assert result.corrected == 1
    repaired = notes.get(note.id)
    assert repaired.body == expected_body
    assert repaired.status == "verified"
    assert repaired.source_events == [f"sess-1:{evt.id}"]
    assert result.items[0]["evidence_event"] == f"sess-1:{evt.id}"
    assert result.items[0]["reason"]


def test_deterministic_repairs_from_uncited_post_note_session_events(tmp_path: Path) -> None:
    store, transcripts, notes = make_stores(tmp_path)
    transcripts.append(
        "sess-1", "assistant", "message", "Walking out of the PokeCenter at the WEST entrance"
    )
    late_cited = notes.create("PokeCenter is on the east side", "sess-1", source_events=[])
    uncited = notes.create("Use the east entrance", "sess-1")
    transcripts.append("sess-1", "tool", "tool_result", "Hit one-way ledge")
    evt_truth = transcripts.append(
        "sess-1",
        "system",
        "feedback",
        "Ground truth recorded after the notes were written",
        metadata={
            "correction": {
                "contains": "east",
                "replace_with": "west",
                "reason": "Later session transcript proves west",
            }
        },
    )
    transcripts.append("other-session", "assistant", "message", "Unrelated session")
    truth_ref = f"sess-1:{evt_truth.id}"

    result = audit_notes(store, ScriptedDreamer())

    assert result.checked == 2
    assert result.corrected == 2
    assert {item["note_id"] for item in result.items} == {late_cited.id, uncited.id}
    for item in result.items:
        assert item["evidence_event"] == truth_ref
        assert item["new_status"] == "verified"
    assert notes.get(late_cited.id).body == "PokeCenter is on the west side"
    assert notes.get(late_cited.id).source_events == [truth_ref]
    assert notes.get(uncited.id).body == "Use the west entrance"
    assert notes.get(uncited.id).source_events == [truth_ref]


def test_deterministic_skips_non_contradicting_and_stale_notes(tmp_path: Path) -> None:
    store, transcripts, notes = make_stores(tmp_path)
    evt = transcripts.append(
        "sess-1",
        "system",
        "feedback",
        "Ground truth",
        metadata={
            "correction": {
                "contains": "east side",
                "replace_with": "west side",
                "reason": "Verified west",
            }
        },
    )
    ref = f"sess-1:{evt.id}"
    correct = notes.create("PokeCenter is on the west side", "sess-1", source_events=[ref])
    unrelated = notes.create("Brock uses Rock-type Pokemon", "sess-1", source_events=[ref])
    stale = notes.create(
        "PokeCenter is on the east side", "sess-1", source_events=[ref], status="stale"
    )
    before = snapshot_notes(notes)

    result = audit_notes(store, ScriptedDreamer())

    assert result == AuditResult(checked=2, corrected=0, items=[])
    assert snapshot_notes(notes) == before
    assert notes.get(correct.id).body == "PokeCenter is on the west side"
    assert notes.get(unrelated.id).body == "Brock uses Rock-type Pokemon"
    assert notes.get(stale.id).status == "stale"


def test_custom_audit_handler_overrides_deterministic_rules_but_other_stages_do_not(
    tmp_path: Path,
) -> None:
    store, transcripts, notes = make_stores(tmp_path)
    evt = transcripts.append("sess-1", "system", "feedback", "Correction: east side -> west side")
    note = notes.create(
        "PokeCenter is on the east side", "sess-1", source_events=[f"sess-1:{evt.id}"]
    )

    custom = ScriptedDreamer(handlers={"audit": lambda payload: {"corrections": []}})
    suppressed = audit_notes(store, custom)
    assert suppressed == AuditResult(checked=1, corrected=0, items=[])
    assert notes.get(note.id).body == "PokeCenter is on the east side"

    other_stage = ScriptedDreamer(handlers={"consolidate": lambda payload: {"pages": []}})
    repaired = audit_notes(store, other_stage)
    assert repaired.corrected == 1
    assert notes.get(note.id).body == "PokeCenter is on the west side"


def test_deterministic_audit_validates_payload_shape() -> None:
    with pytest.raises(ValueError, match="payload must be a dict"):
        deterministic_audit([])  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="notes"):
        deterministic_audit({"notes": "bad"})


def test_audit_result_and_error_models_validate_inputs(tmp_path: Path) -> None:
    result = AuditResult(checked=2, corrected=1, items=[{"note_id": "n1"}])
    assert result.to_dict() == {"checked": 2, "corrected": 1, "items": [{"note_id": "n1"}]}

    for kwargs in (
        {"checked": -1, "corrected": 0},
        {"checked": 1, "corrected": -1},
        {"checked": True, "corrected": 0},
        {"checked": 1, "corrected": 2},
        {"checked": 1, "corrected": 0, "items": ["bad"]},
    ):
        with pytest.raises(ValueError):
            AuditResult(**kwargs)  # type: ignore[arg-type]

    with pytest.raises(ValueError, match="at least one"):
        AuditValidationError([])

    store = MemStore(tmp_path / "invalid-dreamer")
    with pytest.raises(ValueError, match="complete_json"):
        audit_notes(store, object())  # type: ignore[arg-type]
