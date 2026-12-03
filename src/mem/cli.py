from __future__ import annotations

import argparse
import json
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any

from mem.capture import SessionCapture
from mem.config import PROMPT_PROFILES
from mem.context import ContextManager
from mem.dream import list_dream_runs, rollback_dream, run_dream
from mem.llm import create_dreamer
from mem.models import EVENT_KINDS, NOTE_STATUSES, ROLES, DreamRun
from mem.notes import NoteStore
from mem.prompts import get_prompt_profile
from mem.search import SearchEngine
from mem.store import SCHEMA_VERSION, MemStore
from mem.transcripts import TranscriptStore
from mem.wiki import WikiStore

__all__ = ["build_parser", "collect_status", "main"]

Handler = Callable[[MemStore, argparse.Namespace], int]


def _print_json(payload: Any) -> None:
    print(json.dumps(payload, indent=2, sort_keys=True, ensure_ascii=False))


def _add_common_options(parser: argparse.ArgumentParser, *, json_flag: bool = True) -> None:
    parser.add_argument(
        "--root",
        type=Path,
        default=argparse.SUPPRESS,
        metavar="PATH",
        help="Project root containing .mem/ (default: current working directory)",
    )
    if json_flag:
        parser.add_argument("--json", action="store_true", help="Output machine-readable JSON")


def _parse_metadata(raw: str | None) -> dict[str, Any]:
    if raw is None:
        return {}
    try:
        value = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ValueError(f"--metadata must be valid JSON: {exc}") from exc
    if not isinstance(value, dict) or any(not isinstance(key, str) for key in value):
        raise ValueError("--metadata must be a JSON object with string keys")
    return value


def _parse_csv(values: list[str] | None) -> list[str]:
    items: list[str] = []
    for raw in values or []:
        for part in raw.split(","):
            cleaned = part.strip()
            if cleaned and cleaned not in items:
                items.append(cleaned)
    return items


def _memory_summary(store: MemStore, text: str) -> dict[str, Any]:
    config = store.read_config()
    usage = ContextManager(store).measure(text)
    return {
        **usage.to_dict(),
        "max_context_lines": config.max_context_lines,
        "max_context_bytes": config.max_context_bytes,
    }


def _budget_line(memory: dict[str, Any]) -> str:
    return (
        f"{memory['lines']}/{memory['max_context_lines']} lines, "
        f"{memory['bytes']}/{memory['max_context_bytes']} bytes, "
        f"~{memory['estimated_tokens']} tokens"
    )


def _format_run_summary(run: DreamRun) -> str:
    lines = [
        f"Dream run {run.run_id}: {run.status}",
        f"  Snapshot: {run.snapshot_id or '-'}",
    ]
    for stage in run.stages:
        name = stage.get("name", "unknown")
        if name == "audit":
            detail = f"checked={stage.get('checked', 0)} corrected={stage.get('corrected', 0)}"
        elif name == "consolidate":
            detail = (
                f"pages_upserted={stage.get('pages_upserted', 0)} "
                f"notes_archived={stage.get('notes_archived', 0)} "
                f"links_repaired={stage.get('links_repaired', 0)}"
            )
        elif name == "curate":
            detail = (
                f"candidates={stage.get('candidates', 0)} "
                f"promoted={len(stage.get('promoted', []))} "
                f"demoted={len(stage.get('demoted', []))}"
            )
        else:
            detail = ""
        lines.append(f"  Stage {name}: {detail}")
    lines.append(
        f"  Counts: notes={run.counts.get('notes', 0)} "
        f"(active={run.counts.get('notes_active', 0)}, "
        f"corrected={run.counts.get('notes_corrected', 0)}), "
        f"wiki={run.counts.get('wiki_pages', 0)}"
    )
    lines.append(
        f"  MEMORY.md: {run.counts.get('memory_lines', 0)} lines, "
        f"{run.counts.get('memory_bytes', 0)} bytes"
    )
    if run.bloat_check.get("borges_warning"):
        lines.append(
            f"  WARNING: Borges bloat detected (ratio={run.bloat_check.get('ratio', 0):.3f})"
        )
    if run.status == "completed":
        lines.append(f"  Rollback: mem rollback {run.run_id}")
    return "\n".join(lines)


def collect_status(store: MemStore) -> dict[str, Any]:
    """Collect layer counts, MEMORY.md budget usage, link health, bloat, and last dream run."""
    transcript_stats = TranscriptStore(store).stats()
    notes = NoteStore(store).list()
    wiki = WikiStore(store)
    pages = wiki.list()
    runs = list_dream_runs(store)
    context = ContextManager(store)
    raw_memory = context.load(strict=False)
    memory = _memory_summary(store, raw_memory)
    bloat = wiki.bloat_check()
    notes_by_status = {
        status: sum(1 for note in notes if note.status == status)
        for status in sorted(NOTE_STATUSES)
    }
    return {
        "root": str(store.root),
        "mem_dir": str(store.mem_dir),
        "schema_version": SCHEMA_VERSION,
        "counts": {
            "transcripts": transcript_stats["events"],
            "sessions": transcript_stats["sessions"],
            "notes": len(notes),
            "wiki": len(pages),
            "runs": len(runs),
        },
        "transcripts": transcript_stats,
        "notes_by_status": notes_by_status,
        "memory": memory,
        "broken_links": context.broken_links(raw_memory),
        "dangling_links": wiki.dangling_links(),
        "bloat_check": bloat,
        "borges_warning": bool(bloat["borges_warning"]),
        "last_dream_run": runs[-1].to_dict() if runs else None,
    }


def _cmd_init(store: MemStore, args: argparse.Namespace) -> int:
    manifest = json.loads(store.manifest_path.read_text(encoding="utf-8"))
    payload = {
        "root": str(store.root),
        "mem_dir": str(store.mem_dir),
        "schema_version": manifest["schema_version"],
        "created_at": manifest["created_at"],
    }
    if args.json:
        _print_json(payload)
    else:
        print(f"Initialized memory store at {store.mem_dir} (schema v{SCHEMA_VERSION})")
    return 0


def _cmd_log(store: MemStore, args: argparse.Namespace) -> int:
    metadata = _parse_metadata(args.metadata)
    event = SessionCapture(store).record_event(
        args.session_id,
        role=args.role,
        kind=args.kind,
        content=args.content,
        metadata=metadata,
    )
    if args.json:
        _print_json(event.to_dict())
    else:
        print(f"Logged {event.session_id}:{event.id} (seq={event.seq}, hash={event.hash[:12]}…)")
    return 0


def _cmd_note_add(store: MemStore, args: argparse.Namespace) -> int:
    note = NoteStore(store).create(
        args.body,
        args.session,
        source_events=_parse_csv(args.source),
        tags=_parse_csv(args.tags),
        status=args.status,
    )
    if args.json:
        _print_json(note.to_dict())
    else:
        print(f"Added note {note.id} [{note.status}]")
    return 0


def _cmd_note_list(store: MemStore, args: argparse.Namespace) -> int:
    notes = NoteStore(store).list(status=args.status)
    if args.json:
        _print_json([note.to_dict() for note in notes])
        return 0
    if not notes:
        print("No notes found.")
        return 0
    for note in notes:
        first_line = next((line.strip() for line in note.body.split("\n") if line.strip()), "")
        tags = ",".join(note.tags) or "-"
        print(f"{note.id} [{note.status}] uses={note.use_count} tags={tags} — {first_line}")
    return 0


def _cmd_context(store: MemStore, args: argparse.Namespace) -> int:
    context = ContextManager(store)
    raw = context.load(strict=False)
    memory = _memory_summary(store, raw)
    if args.json:
        _print_json({"memory_md": raw, "budget": memory})
    if not memory["within_budget"]:
        raise ValueError(f"MEMORY.md over budget ({_budget_line(memory)}); run 'mem dream'")
    if not args.json:
        sys.stdout.write(raw)
        print(f"MEMORY.md: {_budget_line(memory)}", file=sys.stderr)
    return 0


def _cmd_search(store: MemStore, args: argparse.Namespace) -> int:
    results = SearchEngine(store).query(
        args.query,
        limit=args.limit,
        include_transcripts=args.include_transcripts,
        expand_wiki=not args.no_expand,
        max_tokens=args.max_tokens,
    )
    if args.json:
        _print_json([result.to_dict() for result in results])
        return 0
    if not results:
        print("No results.")
        return 0
    for result in results:
        print(f"{result.doc_id} [{result.layer}] score={result.score:.4f} — {result.title}")
        print(f"  {result.snippet}")
        if result.source_events:
            print(f"  sources: {', '.join(result.source_events)}")
    return 0


def _cmd_dream(store: MemStore, args: argparse.Namespace) -> int:
    dreamer = create_dreamer(args.provider)
    run = run_dream(store, dreamer)
    if args.json:
        _print_json(run.to_dict())
    else:
        print(_format_run_summary(run))
    return 0


def _cmd_rollback(store: MemStore, args: argparse.Namespace) -> int:
    run = rollback_dream(store, args.run_id)
    if args.json:
        _print_json(run.to_dict())
    else:
        print(
            f"Rolled back dream run {run.run_id} "
            f"(snapshot {run.snapshot_id}, at {run.rolled_back_at})"
        )
    return 0


def _cmd_status(store: MemStore, args: argparse.Namespace) -> int:
    status = collect_status(store)
    if args.json:
        _print_json(status)
        return 0
    counts = status["counts"]
    by_status = status["notes_by_status"]
    print(f"Store: {status['mem_dir']} (schema v{status['schema_version']})")
    print(
        f"  Transcripts: {counts['transcripts']} events across {counts['sessions']} sessions"
    )
    print(
        f"  Notes: {counts['notes']} "
        f"(verified={by_status['verified']}, unverified={by_status['unverified']}, "
        f"stale={by_status['stale']})"
    )
    print(f"  Wiki: {counts['wiki']} pages")
    print(f"  Dream runs: {counts['runs']}")
    memory = status["memory"]
    budget_flag = "ok" if memory["within_budget"] else "OVER BUDGET"
    print(f"  MEMORY.md: {_budget_line(memory)} [{budget_flag}]")
    print(
        f"  Links: {len(status['dangling_links'])} dangling wiki, "
        f"{len(status['broken_links'])} broken in MEMORY.md"
    )
    bloat = status["bloat_check"]
    warning = "WARNING" if status["borges_warning"] else "ok"
    print(f"  Borges check: ratio={bloat['ratio']:.3f} [{warning}]")
    last = status["last_dream_run"]
    if last is None:
        print("  Last dream run: none")
    else:
        print(
            f"  Last dream run: {last['run_id']} [{last['status']}] "
            f"at {last['finished_at'] or last['started_at']}"
        )
    return 0


def _cmd_prompt(store: MemStore, args: argparse.Namespace) -> int:
    profile = args.profile or store.read_config().prompt_profile
    prompt = get_prompt_profile(profile)
    if args.json:
        _print_json({"profile": profile, "prompt": prompt})
    else:
        print(prompt)
    return 0


def _summarize_demo_value(value: Any, indent: int = 2) -> list[str]:
    prefix = " " * indent
    if isinstance(value, dict):
        lines: list[str] = []
        for key, item in value.items():
            if isinstance(item, (dict, list)):
                lines.append(f"{prefix}{key}:")
                lines.extend(_summarize_demo_value(item, indent + 2))
            else:
                lines.append(f"{prefix}{key}: {item}")
        return lines
    if isinstance(value, list):
        lines = []
        for item in value[:20]:
            if isinstance(item, (dict, list)):
                lines.extend(_summarize_demo_value(item, indent))
            else:
                lines.append(f"{prefix}- {item}")
        if len(value) > 20:
            lines.append(f"{prefix}… ({len(value)} items total)")
        return lines
    return [f"{prefix}{value}"]


def _cmd_demo(store: MemStore, args: argparse.Namespace) -> int:
    from mem.demo import run_demo

    result = run_demo(store.root, scenario=args.scenario)
    if args.json:
        _print_json(result)
    else:
        print(f"Demo scenario: {args.scenario}")
        if isinstance(result, dict):
            for line in _summarize_demo_value(result, indent=2):
                print(line)
        else:
            print(result)
    return 0


def _cmd_serve(store: MemStore, args: argparse.Namespace) -> int:
    if not 0 <= args.port <= 65535:
        raise ValueError(f"--port must be between 0 and 65535, got {args.port}")
    from mem.web import serve

    serve(store, host=args.host, port=args.port)
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="mem",
        description="Local-first 4-layer agent memory store and offline Dreaming engine",
    )
    parser.add_argument(
        "--root",
        type=Path,
        default=None,
        metavar="PATH",
        help="Project root containing .mem/ (default: current working directory)",
    )
    subparsers = parser.add_subparsers(dest="command")

    def add_command(
        name: str,
        help_text: str,
        handler: Handler,
        *,
        json_flag: bool = True,
    ) -> argparse.ArgumentParser:
        sub = subparsers.add_parser(name, help=help_text)
        _add_common_options(sub, json_flag=json_flag)
        sub.set_defaults(handler=handler)
        return sub

    add_command("init", "Initialize the .mem/ store", _cmd_init)

    log_parser = add_command("log", "Append a transcript event", _cmd_log)
    log_parser.add_argument("session_id", help="Session identifier")
    log_parser.add_argument("--role", required=True, choices=sorted(ROLES))
    log_parser.add_argument("--kind", required=True, choices=sorted(EVENT_KINDS))
    log_parser.add_argument("--content", required=True, help="Event content text")
    log_parser.add_argument("--metadata", default=None, help="JSON object metadata")

    note_parser = subparsers.add_parser("note", help="Create or list memory notes")
    note_sub = note_parser.add_subparsers(dest="note_command")
    note_add = note_sub.add_parser("add", help="Add a memory note")
    _add_common_options(note_add)
    note_add.set_defaults(handler=_cmd_note_add)
    note_add.add_argument("--session", required=True, help="Session identifier")
    note_add.add_argument("--body", required=True, help="Markdown note body")
    note_add.add_argument("--status", default="unverified", choices=sorted(NOTE_STATUSES))
    note_add.add_argument(
        "--tags", action="append", default=None, help="Comma-separated tags (e.g. a,b)"
    )
    note_add.add_argument(
        "--source",
        action="append",
        default=None,
        help="Comma-separated transcript refs (e.g. sess:evt_000001,sess:evt_000002)",
    )

    note_list = note_sub.add_parser("list", help="List memory notes")
    _add_common_options(note_list)
    note_list.set_defaults(handler=_cmd_note_list)
    note_list.add_argument("--status", default=None, choices=sorted(NOTE_STATUSES))

    add_command("context", "Print bounded MEMORY.md and budget summary", _cmd_context)

    search_parser = add_command("search", "Hybrid BM25 + wiki search", _cmd_search)
    search_parser.add_argument("query", help="Search query")
    search_parser.add_argument("--limit", type=int, default=10, help="Maximum results")
    search_parser.add_argument(
        "--max-tokens", type=int, default=2000, help="Snippet token budget"
    )
    search_parser.add_argument(
        "--include-transcripts", action="store_true", help="Include raw transcript events"
    )
    search_parser.add_argument(
        "--no-expand", action="store_true", help="Disable 1-hop wiki link expansion"
    )

    dream_parser = add_command("dream", "Run offline Dreaming pipeline", _cmd_dream)
    dream_parser.add_argument(
        "--provider",
        default="scripted",
        choices=["scripted", "openai", "kimi", "claude"],
        help="Dreamer backend (default: scripted)",
    )

    rollback_parser = add_command("rollback", "Restore a pre-dream snapshot", _cmd_rollback)
    rollback_parser.add_argument("run_id", help="Dream run ID to roll back")

    add_command("status", "Show store counts, budget, links, and last run", _cmd_status)

    prompt_parser = add_command("prompt", "Print an online prompt profile", _cmd_prompt)
    prompt_parser.add_argument(
        "--profile",
        default=None,
        choices=sorted(PROMPT_PROFILES),
        help="Prompt profile (default: store config prompt_profile)",
    )

    demo_parser = add_command("demo", "Run E2E demo scenarios", _cmd_demo)
    demo_parser.add_argument(
        "--scenario",
        default="all",
        choices=["all", "mt-moon", "continual-learning"],
        help="Demo scenario to run (default: all)",
    )

    serve_parser = add_command(
        "serve", "Serve the local read-only web dashboard", _cmd_serve, json_flag=False
    )
    serve_parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    serve_parser.add_argument(
        "--port", type=int, default=8765, help="Bind port (default: 8765, 0 for ephemeral)"
    )

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    handler: Handler | None = getattr(args, "handler", None)
    if handler is None:
        parser.print_help(sys.stderr)
        return 2

    root = args.root if args.root is not None else Path.cwd()
    try:
        store = MemStore(root)
        return handler(store, args)
    except Exception as exc:
        print(f"mem: error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
