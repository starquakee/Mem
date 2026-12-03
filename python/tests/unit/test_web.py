from __future__ import annotations

import json
import os
import queue
import re
import signal
import subprocess
import sys
import threading
import urllib.error
import urllib.request
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

from mem.context import ContextManager
from mem.dream import run_dream
from mem.llm import ScriptedDreamer
from mem.models import DreamRun
from mem.notes import NoteStore
from mem.store import MemStore
from mem.transcripts import TranscriptStore
from mem.web import INDEX_HTML_PATH, create_server, serve
from mem.wiki import WikiStore

REPO_ROOT = Path(__file__).resolve().parents[2]


def seed_store(root: Path) -> tuple[MemStore, DreamRun]:
    store = MemStore(root)
    transcripts = TranscriptStore(store)
    notes = NoteStore(store)
    wiki = WikiStore(store)

    e1 = transcripts.append("sess-1", "user", "message", "Where is the PokeCenter?")
    e2 = transcripts.append(
        "sess-1",
        "assistant",
        "message",
        "Walking out of the PokeCenter at the WEST entrance <script>alert('xss')</script>",
    )
    e3 = transcripts.append(
        "sess-1",
        "system",
        "feedback",
        "Ground truth correction",
        metadata={
            "correction": {
                "contains": "east side",
                "replace_with": "west side",
                "reason": "West entrance verified",
            }
        },
    )
    transcripts.append("sess-2", "user", "message", "Always cite sources.")

    route_note = notes.create(
        "PokeCenter is on the east side <img src=x onerror=alert(1)>",
        "sess-1",
        source_events=[f"sess-1:{e1.id}", f"sess-1:{e2.id}"],
        tags=["route"],
    )
    notes.create(
        "Always cite sources.",
        "sess-2",
        source_events=["sess-2:evt_000001"],
        tags=["policy"],
        status="verified",
    )

    wiki.upsert(
        "alpha",
        "Alpha Topic",
        "# Alpha\n\nLinks to [[beta]].",
        source_notes=[route_note.id],
        source_events=[f"sess-1:{e3.id}"],
    )
    wiki.upsert("beta", "Beta Topic", "# Beta\n\nBack to [[alpha|Alpha page]].")
    ContextManager(store).write("# Memory Index\n\n- Legacy entry before dream\n")

    run = run_dream(store, ScriptedDreamer())
    wiki.upsert(
        "alpha",
        "Alpha Topic",
        "# Alpha\n\nLinks to [[beta]] and [[missing-page]].",
        source_notes=[route_note.id],
        source_events=[f"sess-1:{e3.id}"],
    )
    return store, run


@pytest.fixture
def dashboard_server(tmp_path: Path) -> Iterator[tuple[str, MemStore, DreamRun]]:
    store, run = seed_store(tmp_path)
    server = create_server(store, host="127.0.0.1", port=0)
    thread = threading.Thread(
        target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
    )
    thread.start()
    base_url = f"http://127.0.0.1:{server.server_port}"
    try:
        yield base_url, store, run
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def request(
    url: str, method: str = "GET", body: bytes | None = None
) -> tuple[int, dict[str, str], bytes]:
    req = urllib.request.Request(url, data=body, method=method)
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, dict(resp.headers.items()), resp.read()
    except urllib.error.HTTPError as exc:
        return exc.code, dict(exc.headers.items()), exc.read()


def get_json(url: str) -> tuple[int, dict[str, str], Any]:
    status, headers, raw = request(url)
    return status, headers, json.loads(raw.decode("utf-8"))


def assert_security_headers(headers: dict[str, str]) -> None:
    assert headers.get("X-Content-Type-Options") == "nosniff"
    csp = headers.get("Content-Security-Policy", "")
    assert "default-src 'none'" in csp
    assert "script-src 'sha256-" in csp
    assert "style-src 'sha256-" in csp
    assert "connect-src 'self'" in csp
    assert "frame-ancestors 'none'" in csp
    assert "base-uri 'none'" in csp
    assert "'unsafe-inline'" not in csp
    assert "'unsafe-eval'" not in csp
    assert headers.get("X-Frame-Options") == "DENY"
    assert headers.get("Referrer-Policy") == "no-referrer"
    assert headers.get("Cache-Control") == "no-store"


def tree_bytes(root: Path) -> dict[str, bytes]:
    return {
        path.relative_to(root).as_posix(): path.read_bytes()
        for path in sorted(root.rglob("*"))
        if path.is_file()
    }


def test_index_serves_self_contained_html_with_strict_csp(
    dashboard_server: tuple[str, MemStore, DreamRun],
) -> None:
    base_url, _, _ = dashboard_server
    status, headers, raw = request(f"{base_url}/")
    html = raw.decode("utf-8")

    assert status == 200
    assert headers["Content-Type"] == "text/html; charset=utf-8"
    assert_security_headers(headers)
    assert "<!DOCTYPE html>" in html
    assert "<title>Mem — Agent Memory Observatory</title>" in html
    for section_id in (
        "overview-cards",
        "memory-viewer",
        "wiki-graph",
        "wiki-reader",
        "transcript-timeline",
        "dream-run-list",
        "dream-run-detail",
    ):
        assert f'id="{section_id}"' in html

    assert not re.search(r"\son[a-z]+\s*=", html, flags=re.IGNORECASE)
    assert not re.search(r"(?:src|href)\s*=\s*['\"]https?://", html, flags=re.IGNORECASE)
    assert "innerHTML" not in html
    assert INDEX_HTML_PATH.read_text(encoding="utf-8") == html


def test_overview_endpoint_returns_counts_budget_and_bloat(
    dashboard_server: tuple[str, MemStore, DreamRun],
) -> None:
    base_url, store, run = dashboard_server
    status, headers, data = get_json(f"{base_url}/api/overview")

    assert status == 200
    assert headers["Content-Type"] == "application/json; charset=utf-8"
    assert_security_headers(headers)
    assert data["root"] == str(store.root)
    assert data["schema_version"] == 1
    assert data["counts"]["sessions"] == 2
    assert data["counts"]["transcripts"] == 4
    assert data["counts"]["notes"] == 2
    assert data["counts"]["wiki"] >= 2
    assert data["counts"]["runs"] == 1
    assert data["memory"]["within_budget"] is True
    assert data["memory"]["max_context_lines"] == 200
    assert data["memory"]["max_context_bytes"] == 25600
    assert data["memory_md"] == run.after_memory_md
    assert data["borges_warning"] is False
    assert data["borges_ratio_warn"] == 0.8
    assert "wiki_chars" in data["bloat_check"] and "source_chars" in data["bloat_check"]


def test_transcripts_endpoint_returns_sessions_events_and_chain_status(
    dashboard_server: tuple[str, MemStore, DreamRun],
) -> None:
    base_url, _, _ = dashboard_server
    status, headers, data = get_json(f"{base_url}/api/transcripts")

    assert status == 200
    assert_security_headers(headers)
    assert data["stats"]["sessions"] == 2
    assert data["stats"]["events"] == 4
    sessions = {item["session_id"]: item for item in data["sessions"]}
    assert set(sessions) == {"sess-1", "sess-2"}
    assert sessions["sess-1"]["event_count"] == 3
    assert sessions["sess-1"]["chain_valid"] is True
    assert sessions["sess-1"]["events"][0]["id"] == "evt_000001"
    assert len(sessions["sess-1"]["events"][0]["hash"]) == 64
    assert "<script>alert('xss')</script>" in sessions["sess-1"]["events"][1]["content"]


def test_notes_endpoint_returns_notes_with_provenance(
    dashboard_server: tuple[str, MemStore, DreamRun],
) -> None:
    base_url, _, _ = dashboard_server
    status, headers, data = get_json(f"{base_url}/api/notes")

    assert status == 200
    assert_security_headers(headers)
    assert data["total"] == 2
    assert len(data["notes"]) == 2
    for note in data["notes"]:
        assert note["id"].startswith("note-")
        assert note["status"] in {"verified", "unverified", "stale"}
        assert isinstance(note["source_events"], list)


def test_wiki_endpoint_returns_pages_graph_and_dangling_links(
    dashboard_server: tuple[str, MemStore, DreamRun],
) -> None:
    base_url, _, _ = dashboard_server
    status, headers, data = get_json(f"{base_url}/api/wiki")

    assert status == 200
    assert_security_headers(headers)
    slugs = {page["slug"] for page in data["pages"]}
    assert {"alpha", "beta"}.issubset(slugs)
    assert {"alpha", "beta"}.issubset({node["slug"] for node in data["graph"]["nodes"]})
    assert {"source": "alpha", "target": "beta"} in data["graph"]["edges"]
    assert {"source": "beta", "target": "alpha"} in data["graph"]["edges"]
    assert {"source": "alpha", "target": "missing-page"} in data["dangling_links"]
    assert data["bloat_check"]["borges_warning"] is False


def test_runs_endpoint_returns_dream_reports_with_before_after_memory_md(
    dashboard_server: tuple[str, MemStore, DreamRun],
) -> None:
    base_url, _, run = dashboard_server
    status, headers, data = get_json(f"{base_url}/api/runs")

    assert status == 200
    assert_security_headers(headers)
    assert data["total"] == 1
    report = data["runs"][0]
    assert report["run_id"] == run.run_id
    assert report["status"] == "completed"
    assert report["before_memory_md"] == "# Memory Index\n\n- Legacy entry before dream\n"
    assert report["after_memory_md"] == run.after_memory_md
    assert [stage["name"] for stage in report["stages"]] == ["audit", "consolidate", "curate"]
    assert report["counts"]["notes_corrected"] == 1
    assert report["snapshot_id"] == run.run_id


@pytest.mark.parametrize("method", ["POST", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD"])
@pytest.mark.parametrize("path", ["/", "/api/overview", "/api/wiki"])
def test_non_get_methods_return_405(
    dashboard_server: tuple[str, MemStore, DreamRun], method: str, path: str
) -> None:
    base_url, _, _ = dashboard_server
    status, headers, raw = request(f"{base_url}{path}", method=method, body=b"{}")

    assert status == 405
    assert "GET" in headers.get("Allow", "")
    assert_security_headers(headers)
    if method == "HEAD":
        assert raw == b""
    else:
        assert "read-only" in json.loads(raw.decode("utf-8"))["error"]


@pytest.mark.parametrize(
    "path",
    ["/nope", "/api", "/api/unknown", "/api/notes/note-1", "/../pyproject.toml", "/web/index.html"],
)
def test_unknown_paths_return_404(
    dashboard_server: tuple[str, MemStore, DreamRun], path: str
) -> None:
    base_url, _, _ = dashboard_server
    status, headers, raw = request(f"{base_url}{path}")

    assert status == 404
    assert_security_headers(headers)
    assert "error" in json.loads(raw.decode("utf-8"))


def test_xss_payloads_are_never_interpolated_into_html(
    dashboard_server: tuple[str, MemStore, DreamRun],
) -> None:
    base_url, store, _ = dashboard_server
    NoteStore(store).create("<svg onload=alert(1)>", "sess-2", tags=["xss"])

    _, html_headers, raw_html = request(f"{base_url}/")
    html = raw_html.decode("utf-8")
    assert_security_headers(html_headers)
    assert "<svg onload=alert(1)>" not in html
    assert "<script>alert('xss')</script>" not in html

    _, _, notes_data = get_json(f"{base_url}/api/notes")
    assert any("<svg onload=alert(1)>" in note["body"] for note in notes_data["notes"])


def test_all_endpoints_are_read_only(
    dashboard_server: tuple[str, MemStore, DreamRun],
) -> None:
    base_url, store, _ = dashboard_server
    before = tree_bytes(store.mem_dir)

    for path in ("/", "/api/overview", "/api/transcripts", "/api/notes", "/api/wiki", "/api/runs"):
        status, _, _ = request(f"{base_url}{path}")
        assert status == 200
    request(f"{base_url}/api/notes", method="POST", body=b'{"body": "mutate"}')

    assert tree_bytes(store.mem_dir) == before


def test_create_server_rejects_invalid_arguments(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    for bad_port in (-1, 65536, True, "8765"):
        with pytest.raises(ValueError, match="port"):
            create_server(store, port=bad_port)  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="MemStore"):
        create_server(object())  # type: ignore[arg-type]


def test_serve_prints_bound_ephemeral_url_and_shuts_down_cleanly(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    store = MemStore(tmp_path)
    seen_ports: list[int] = []

    def fake_serve_forever(self: Any) -> None:
        seen_ports.append(self.server_port)
        raise KeyboardInterrupt

    monkeypatch.setattr("mem.web.MemDashboardServer.serve_forever", fake_serve_forever)
    serve(store, host="127.0.0.1", port=0)

    out = capsys.readouterr().out
    assert len(seen_ports) == 1 and seen_ports[0] > 0
    assert f"http://127.0.0.1:{seen_ports[0]}" in out
    assert "Stopped Mem dashboard." in out


def test_cli_serve_port_zero_binds_ephemeral_port_and_handles_sigint(tmp_path: Path) -> None:
    store = MemStore(tmp_path)
    env = os.environ.copy()
    env["PYTHONPATH"] = str(REPO_ROOT / "src")
    proc = subprocess.Popen(
        [sys.executable, "-m", "mem.cli", "--root", str(store.root), "serve", "--port", "0"],
        cwd=tmp_path,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
    )
    lines: queue.Queue[str] = queue.Queue()

    def _reader() -> None:
        assert proc.stdout is not None
        for line in proc.stdout:
            lines.put(line)

    reader = threading.Thread(target=_reader, daemon=True)
    reader.start()
    try:
        first_line = lines.get(timeout=15)
        match = re.search(r"http://127\.0\.0\.1:(\d+)", first_line)
        assert match is not None, first_line
        port = int(match.group(1))
        assert port > 0

        status, headers, data = get_json(f"http://127.0.0.1:{port}/api/overview")
        assert status == 200
        assert_security_headers(headers)
        assert data["counts"]["notes"] == 0

        proc.send_signal(signal.SIGINT)
        assert proc.wait(timeout=10) == 0
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
