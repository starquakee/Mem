from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from mem.capture import SessionCapture
from mem.context import ContextManager
from mem.demo import run_demo, run_mt_moon_demo
from mem.notes import NoteStore
from mem.search import SearchEngine
from mem.store import MemStore
from mem.transcripts import TranscriptStore
from mem.wiki import WikiStore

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
        timeout=60,
        check=False,
    )


def test_mt_moon_demo_corrects_wrong_note_and_surfaces_route_in_session2(tmp_path: Path) -> None:
    result = run_mt_moon_demo(tmp_path)

    assert result["passed"] is True
    assert result["scenario"] == "mt-moon"
    assert result["ledge_hits"] == 3
    assert result["hash_chain_valid"] is True

    store = MemStore(tmp_path)
    transcripts = TranscriptStore(store)
    notes = NoteStore(store)
    wiki = WikiStore(store)

    s1_events = transcripts.read_session("mt-moon-1")
    assert transcripts.verify_chain("mt-moon-1") is True
    assert "WEST entrance of Mt. Moon" in s1_events[0].content

    ledge_events = [event for event in s1_events if event.metadata.get("blocked") is True]
    assert len(ledge_events) == 3
    assert all("one-way ledge" in event.content for event in ledge_events)

    truth_events = [event for event in s1_events if "correction" in event.metadata]
    assert len(truth_events) == 1
    truth = truth_events[0]
    assert truth.metadata["correction"]["contains"] == "east side"
    assert truth.metadata["correction"]["replace_with"] == "west side"
    assert truth.metadata["correction"]["reason"]
    truth_ref = f"mt-moon-1:{truth.id}"

    audit = result["audit"]
    assert audit["checked"] == 1
    assert audit["corrected"] == 1
    assert audit["new_status"] == "verified"
    assert audit["evidence_event"] == truth_ref

    note = notes.get(result["note_id"])
    assert note.body == "PokeCenter is on the west side of Mt. Moon"
    assert "east side" not in note.body
    assert "mt-moon-1:evt_000001" in note.source_events
    assert truth_ref in note.source_events

    page = wiki.get("mt-moon")
    assert "PokeCenter is on the west side of Mt. Moon" in page.body
    assert "east side" not in page.body
    assert note.id in page.source_notes
    assert truth_ref in page.source_events
    assert wiki.dangling_links() == []

    memory_md = ContextManager(store).load(strict=True)
    usage = ContextManager(store).measure(memory_md)
    assert usage.within_budget is True
    assert "[[mt-moon]]" in memory_md
    assert "PokeCenter is on the west side of Mt. Moon" in memory_md
    assert "east side" not in memory_md

    hits = SearchEngine(store).query("Mt. Moon PokeCenter entrance")
    wiki_hit = next(hit for hit in hits if hit.doc_id == "wiki:mt-moon")
    assert "west side" in wiki_hit.snippet
    assert truth_ref in wiki_hit.source_events

    session2 = SessionCapture(store).session_start()
    assert session2["warnings"] == []
    assert session2["budget"].within_budget is True
    assert "- [[mt-moon]] — PokeCenter is on the west side of Mt. Moon" in session2["memory_md"]
    assert "east side" not in session2["memory_md"]
    assert result["session2_context"]["contains_east_side"] is False
    assert result["session2_context"]["contains_corrected_route"] is True


def test_mt_moon_demo_via_real_cli_subprocess(tmp_path: Path) -> None:
    root = tmp_path / "store"
    init = run_mem("--root", str(root), "init", cwd=tmp_path)
    assert init.returncode == 0, init.stderr

    text_run = run_mem("--root", str(root), "demo", "--scenario", "mt-moon", cwd=tmp_path)
    assert text_run.returncode == 0, text_run.stderr
    assert "Demo scenario: mt-moon" in text_run.stdout
    assert "passed: True" in text_run.stdout
    assert "PokeCenter is on the west side of Mt. Moon" in text_run.stdout
    assert "surfaces_wiki_pointer: True" in text_run.stdout

    status = json.loads(
        run_mem("--root", str(root), "status", "--json", cwd=tmp_path).stdout
    )
    assert status["counts"]["sessions"] == 2
    assert status["counts"]["runs"] == 1
    assert status["memory"]["within_budget"] is True
    assert status["dangling_links"] == []
    assert status["broken_links"] == []

    json_root = tmp_path / "json-store"
    json_run = run_mem(
        "--root", str(json_root), "demo", "--scenario", "mt-moon", "--json", cwd=tmp_path
    )
    assert json_run.returncode == 0, json_run.stderr
    payload = json.loads(json_run.stdout)
    assert payload["passed"] is True
    assert payload["scenario"] == "mt-moon"
    mt_moon = payload["scenarios"]["mt-moon"]
    assert mt_moon["audit"]["new_status"] == "verified"
    assert mt_moon["session2_context"]["contains_east_side"] is False
    assert mt_moon["session2_context"]["contains_corrected_route"] is True
    assert (json_root / ".mem" / "wiki" / "mt-moon.md").is_file()


def test_demo_rejects_reused_sessions_and_unknown_scenarios(tmp_path: Path) -> None:
    run_mt_moon_demo(tmp_path)

    with pytest.raises(ValueError, match="already exist"):
        run_mt_moon_demo(tmp_path)
    with pytest.raises(ValueError, match="Unknown demo scenario"):
        run_demo(tmp_path, scenario="not-a-scenario")

    reused = run_mem(
        "--root", str(tmp_path), "demo", "--scenario", "mt-moon", cwd=tmp_path
    )
    assert reused.returncode != 0
    assert "mem: error:" in reused.stderr
    assert "Traceback" not in reused.stderr

    unknown = run_mem(
        "--root", str(tmp_path), "demo", "--scenario", "bogus", cwd=tmp_path
    )
    assert unknown.returncode != 0
    assert "invalid choice" in unknown.stderr
