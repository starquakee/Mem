from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from mem.capture import SessionCapture
from mem.context import ContextManager, extract_links
from mem.demo import run_continual_learning_demo, run_mt_moon_demo
from mem.notes import NoteStore
from mem.search import SearchEngine
from mem.store import MemStore
from mem.transcripts import TranscriptStore
from mem.wiki import WikiStore, summarize_body

REPO_ROOT = Path(__file__).resolve().parents[2]
MEM_BIN = shutil.which("mem") or str(Path(sys.executable).parent / "mem")


def run_mem(*args: str, cwd: Path) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env.pop("OPENAI_API_KEY", None)
    return subprocess.run(
        [str(MEM_BIN), *args],
        cwd=cwd,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=120,
        check=False,
    )


def _assert_continual_learning_postconditions(root: Path, result: dict) -> None:
    assert result["passed"] is True
    assert result["scenario"] == "continual-learning"
    assert result["improved"] is True

    baseline = result["baseline"]["accuracy"]
    accuracies = [item["accuracy"] for item in result["session_accuracies"]]
    assert len(accuracies) == 3
    assert baseline < accuracies[0] < accuracies[-1]
    assert result["later_session_accuracy"] == accuracies[-1]
    assert result["accuracy_improvement"] > 0.5

    assert result["notes_total"] > 300
    assert result["noise_notes"] >= 300
    assert result["distinct_note_bodies"] == result["notes_total"]
    assert len(result["dream_rounds"]) == 3
    assert all(round_info["within_budget"] for round_info in result["dream_rounds"])

    store = MemStore(root)
    notes = NoteStore(store)
    wiki = WikiStore(store)
    transcripts = TranscriptStore(store)

    all_notes = notes.list()
    assert len(all_notes) == result["notes_total"]
    assert len({note.body for note in all_notes}) == len(all_notes)

    promoted = result["rules_promoted_in_memory"]
    assert set(promoted) == set(result["rules_searchable"])
    assert len(promoted) == result["rules_learned"] >= 6

    session_start = SessionCapture(store).session_start()
    assert session_start["warnings"] == []
    assert session_start["budget"].within_budget is True
    memory_md = session_start["memory_md"]
    usage = ContextManager(store).measure(memory_md)
    assert usage.lines <= 200
    assert usage.bytes <= 25600
    assert usage.within_budget is True

    for slug in promoted:
        note_ids = result["rule_note_ids"][slug]
        assert len(note_ids) == 1
        note = notes.get(note_ids[0])
        assert note.status == "stale"
        assert note.use_count > 0
        assert any(
            event.session_id in {"cl-s2", "cl-s3"} and event.kind == "feedback"
            for ref in note.source_events
            for event in [transcripts.get_event(ref)]
        )

        page = wiki.get(slug)
        assert note.id in page.source_notes
        assert page.body.count(note.body) == 1
        assert f"[[{slug}]]" in memory_md
        assert f"- [[{slug}]] — {summarize_body(page.body)}" in memory_md

        hits = SearchEngine(store).query(page.title, limit=5)
        assert any(hit.doc_id in {f"wiki:{slug}", f"note:{note.id}"} for hit in hits)

    for session_id in result["sessions"]:
        assert transcripts.verify_chain(session_id) is True
    s1_feedback = [
        event
        for event in transcripts.read_session("cl-s1")
        if event.kind == "feedback" and "correct" in event.metadata
    ]
    assert any(event.metadata["correct"] is False for event in s1_feedback)
    assert any(event.metadata["correct"] is True for event in s1_feedback)

    final_memory_links = extract_links(memory_md)
    assert set(promoted).issubset(final_memory_links)
    assert ContextManager(store).broken_links() == []
    assert wiki.dangling_links() == []
    assert result["borges_warning"] is False


def test_continual_learning_demo_improves_over_stateless_baseline(tmp_path: Path) -> None:
    mt_moon = run_mt_moon_demo(tmp_path)
    assert mt_moon["passed"] is True

    result = run_continual_learning_demo(tmp_path)

    assert result["questions_per_session"] == 40
    _assert_continual_learning_postconditions(tmp_path, result)

    store = MemStore(tmp_path)
    memory_md = SessionCapture(store).session_start()["memory_md"]
    assert "[[mt-moon]]" in memory_md
    assert "PokeCenter is on the west side of Mt. Moon" in memory_md
    assert "east side" not in memory_md

    runs = sorted((tmp_path / ".mem" / "runs").glob("*.json"))
    assert len(runs) == 4


def test_continual_learning_demo_via_real_cli_subprocess(tmp_path: Path) -> None:
    root = tmp_path / "cl-store"
    init = run_mem("--root", str(root), "init", cwd=tmp_path)
    assert init.returncode == 0, init.stderr

    demo = run_mem(
        "--root",
        str(root),
        "demo",
        "--scenario",
        "continual-learning",
        "--json",
        cwd=tmp_path,
    )
    assert demo.returncode == 0, demo.stderr
    payload = json.loads(demo.stdout)
    assert payload["passed"] is True
    assert payload["scenario"] == "continual-learning"
    assert payload["store"]["notes"] > 300
    assert payload["store"]["memory_md"]["within_budget"] is True

    _assert_continual_learning_postconditions(root, payload["scenarios"]["continual-learning"])

    status = json.loads(
        run_mem("--root", str(root), "status", "--json", cwd=tmp_path).stdout
    )
    assert status["counts"]["sessions"] == 3
    assert status["counts"]["notes"] > 300
    assert status["counts"]["runs"] == 3
    assert status["memory"]["lines"] <= 200
    assert status["memory"]["bytes"] <= 25600
    assert status["memory"]["within_budget"] is True
    assert status["dangling_links"] == []
    assert status["broken_links"] == []


def test_continual_learning_validates_question_count(tmp_path: Path) -> None:
    for bad in (0, -3, True, 2.5):
        with pytest.raises(ValueError, match="questions must be a positive int"):
            run_continual_learning_demo(tmp_path, questions=bad)  # type: ignore[arg-type]
