from __future__ import annotations

import base64
import hashlib
import json
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from mem.context import ContextManager
from mem.dream import list_dream_runs
from mem.notes import NoteStore
from mem.store import MemStore
from mem.transcripts import TranscriptStore
from mem.wiki import WikiStore

__all__ = [
    "DEFAULT_HOST",
    "DEFAULT_PORT",
    "INDEX_HTML_PATH",
    "MemDashboardServer",
    "build_content_security_policy",
    "create_server",
    "serve",
]

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8765
_PACKAGE_ROOT = Path(__file__).resolve().parents[2]
INDEX_HTML_PATH = (
    _PACKAGE_ROOT / "web" / "index.html"
    if (_PACKAGE_ROOT / "web" / "index.html").is_file()
    else Path(__file__).resolve().parents[3] / "web" / "index.html"
)

_INLINE_SCRIPT_RE = re.compile(r"<script(?![^>]*\bsrc\s*=)[^>]*>(.*?)</script>", re.DOTALL | re.I)
_INLINE_STYLE_RE = re.compile(r"<style[^>]*>(.*?)</style>", re.DOTALL | re.I)


def _csp_hash(source: str) -> str:
    digest = hashlib.sha256(source.encode("utf-8")).digest()
    return "'sha256-" + base64.b64encode(digest).decode("ascii") + "'"


def build_content_security_policy(html: str) -> str:
    """Build a strict CSP allowing only the page's own inline script/style blocks by hash."""
    script_hashes = [_csp_hash(match.group(1)) for match in _INLINE_SCRIPT_RE.finditer(html)]
    style_hashes = [_csp_hash(match.group(1)) for match in _INLINE_STYLE_RE.finditer(html)]
    script_src = " ".join(["script-src", *script_hashes]) if script_hashes else "script-src 'none'"
    style_src = " ".join(["style-src", *style_hashes]) if style_hashes else "style-src 'none'"
    return "; ".join(
        [
            "default-src 'none'",
            script_src,
            style_src,
            "connect-src 'self'",
            "img-src 'self' data:",
            "font-src 'self'",
            "object-src 'none'",
            "base-uri 'none'",
            "form-action 'none'",
            "frame-ancestors 'none'",
        ]
    )


def _build_overview(store: MemStore) -> dict[str, Any]:
    transcripts = TranscriptStore(store)
    transcript_stats = transcripts.stats()
    notes = NoteStore(store).list()
    wiki = WikiStore(store)
    pages = wiki.list()
    runs = list_dream_runs(store)
    context = ContextManager(store)
    memory_md = context.load(strict=False)
    usage = context.measure(memory_md)
    config = store.read_config()
    bloat = wiki.bloat_check()
    return {
        "root": str(store.root),
        "mem_dir": str(store.mem_dir),
        "schema_version": store.SCHEMA_VERSION,
        "prompt_profile": config.prompt_profile,
        "counts": {
            "transcripts": transcript_stats["events"],
            "sessions": transcript_stats["sessions"],
            "notes": len(notes),
            "wiki": len(pages),
            "runs": len(runs),
        },
        "transcripts": transcript_stats,
        "notes_by_status": {
            status: sum(1 for note in notes if note.status == status)
            for status in ("verified", "unverified", "stale")
        },
        "memory": {
            **usage.to_dict(),
            "max_context_lines": config.max_context_lines,
            "max_context_bytes": config.max_context_bytes,
        },
        "memory_md": memory_md,
        "broken_links": context.broken_links(memory_md),
        "dangling_links": wiki.dangling_links(),
        "bloat_check": bloat,
        "borges_ratio_warn": config.borges_ratio_warn,
        "borges_warning": bool(bloat["borges_warning"]),
        "last_dream_run": runs[-1].to_dict() if runs else None,
    }


def _build_transcripts(store: MemStore) -> dict[str, Any]:
    transcripts = TranscriptStore(store)
    sessions: list[dict[str, Any]] = []
    for session_id in transcripts.list_sessions():
        events = transcripts.read_session(session_id)
        sessions.append(
            {
                "session_id": session_id,
                "event_count": len(events),
                "chain_valid": transcripts.verify_chain(session_id),
                "events": [event.to_dict() for event in events],
            }
        )
    return {"stats": transcripts.stats(), "sessions": sessions}


def _build_notes(store: MemStore) -> dict[str, Any]:
    notes = NoteStore(store).list()
    return {"total": len(notes), "notes": [note.to_dict() for note in notes]}


def _build_wiki(store: MemStore) -> dict[str, Any]:
    wiki = WikiStore(store)
    return {
        "pages": [page.to_dict() for page in wiki.list()],
        "graph": wiki.graph(),
        "dangling_links": wiki.dangling_links(),
        "bloat_check": wiki.bloat_check(),
    }


def _build_runs(store: MemStore) -> dict[str, Any]:
    runs = list_dream_runs(store)
    runs.reverse()
    return {"total": len(runs), "runs": [run.to_dict() for run in runs]}


class MemDashboardServer(ThreadingHTTPServer):
    """Read-only threaded HTTP server bound to a single MemStore."""

    daemon_threads = True
    allow_reuse_address = True

    def __init__(
        self,
        server_address: tuple[str, int],
        store: MemStore,
        index_html: str,
    ) -> None:
        self.store = store
        self.index_html_bytes = index_html.encode("utf-8")
        self.content_security_policy = build_content_security_policy(index_html)
        super().__init__(server_address, MemDashboardHandler)


class MemDashboardHandler(BaseHTTPRequestHandler):
    """Serve the dashboard HTML and read-only JSON snapshots with strict security headers."""

    protocol_version = "HTTP/1.1"
    server_version = "MemDashboard/0.1"

    @property
    def dashboard_server(self) -> MemDashboardServer:
        assert isinstance(self.server, MemDashboardServer)
        return self.server

    def _send_security_headers(self) -> None:
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", self.dashboard_server.content_security_policy)
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Cache-Control", "no-store")

    def _send_bytes(
        self,
        status: int,
        body: bytes,
        content_type: str,
        *,
        extra_headers: dict[str, str] | None = None,
        include_body: bool = True,
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self._send_security_headers()
        for key, value in (extra_headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if include_body and body:
            self.wfile.write(body)

    def _send_json(
        self,
        status: int,
        payload: dict[str, Any],
        *,
        extra_headers: dict[str, str] | None = None,
        include_body: bool = True,
    ) -> None:
        body = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")
        self._send_bytes(
            status,
            body,
            "application/json; charset=utf-8",
            extra_headers=extra_headers,
            include_body=include_body,
        )

    def do_GET(self) -> None:
        path = urlsplit(self.path).path
        if path in {"/", "/index.html"}:
            self._send_bytes(
                200, self.dashboard_server.index_html_bytes, "text/html; charset=utf-8"
            )
            return

        routes = {
            "/api/overview": _build_overview,
            "/api/transcripts": _build_transcripts,
            "/api/notes": _build_notes,
            "/api/wiki": _build_wiki,
            "/api/runs": _build_runs,
        }
        builder = routes.get(path)
        if builder is None:
            self._send_json(404, {"error": f"Not found: {path}"})
            return

        try:
            payload = builder(self.dashboard_server.store)
        except Exception as exc:
            self._send_json(500, {"error": f"Failed to read store: {exc}"})
            return
        self._send_json(200, payload)

    def _method_not_allowed(self, *, include_body: bool = True) -> None:
        self._send_json(
            405,
            {"error": "Method not allowed: dashboard is read-only (GET only)"},
            extra_headers={"Allow": "GET"},
            include_body=include_body,
        )

    def do_POST(self) -> None:
        self._method_not_allowed()

    def do_PUT(self) -> None:
        self._method_not_allowed()

    def do_DELETE(self) -> None:
        self._method_not_allowed()

    def do_PATCH(self) -> None:
        self._method_not_allowed()

    def do_OPTIONS(self) -> None:
        self._method_not_allowed()

    def do_HEAD(self) -> None:
        self._method_not_allowed(include_body=False)


def create_server(
    store: MemStore,
    host: str = DEFAULT_HOST,
    port: int = 0,
    *,
    index_path: Path | None = None,
) -> MemDashboardServer:
    """Create an unstarted read-only dashboard server (default port=0 for ephemeral binding)."""
    if not isinstance(store, MemStore):
        raise ValueError(f"store must be a MemStore, got {type(store).__name__}")
    if isinstance(port, bool) or not isinstance(port, int) or not 0 <= port <= 65535:
        raise ValueError(f"port must be an integer between 0 and 65535, got {port!r}")
    html_path = Path(index_path) if index_path is not None else INDEX_HTML_PATH
    try:
        index_html = html_path.read_text(encoding="utf-8")
    except FileNotFoundError as exc:
        raise FileNotFoundError(f"Dashboard HTML not found at {html_path}") from exc
    return MemDashboardServer((host, port), store, index_html)


def serve(store: MemStore, host: str = DEFAULT_HOST, port: int = DEFAULT_PORT) -> None:
    """Start the read-only dashboard, print the bound URL, and serve until Ctrl+C."""
    server = create_server(store, host=host, port=port)
    bound_host, bound_port = server.server_address[:2]
    try:
        print(
            f"Serving Mem dashboard at http://{bound_host}:{bound_port} "
            f"(root={store.root}, read-only; Ctrl+C to stop)",
            flush=True,
        )
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped Mem dashboard.", flush=True)
    finally:
        server.server_close()
