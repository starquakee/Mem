from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
MEM_BIN = shutil.which("mem") or str(Path(sys.executable).parent / "mem")


def run_mem(
    *args: str,
    cwd: Path,
    root: Path | None = None,
    root_after: bool = False,
    extra_env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env.pop("OPENAI_API_KEY", None)
    if extra_env:
        env.update(extra_env)
    cmd = [str(MEM_BIN)]
    if root is not None and not root_after:
        cmd.extend(["--root", str(root)])
    cmd.extend(args)
    if root is not None and root_after:
        cmd.extend(["--root", str(root)])
    return subprocess.run(
        cmd,
        cwd=cwd,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=60,
        check=False,
    )


def run_ok(
    *args: str,
    cwd: Path,
    root: Path | None = None,
    root_after: bool = False,
) -> subprocess.CompletedProcess[str]:
    proc = run_mem(*args, cwd=cwd, root=root, root_after=root_after)
    assert proc.returncode == 0, f"command {args} failed: {proc.stderr}"
    return proc


def test_cli_full_workflow_subprocess(tmp_path: Path) -> None:
    init = run_ok("init", cwd=tmp_path)
    assert "Initialized memory store" in init.stdout
    assert (tmp_path / ".mem" / "manifest.json").is_file()

    e1 = run_ok(
        "log",
        "sess-1",
        "--role",
        "assistant",
        "--kind",
        "message",
        "--content",
        "The PokeCenter is on the east side.",
        cwd=tmp_path,
    )
    assert "sess-1:evt_000001" in e1.stdout
    e2 = run_ok(
        "log",
        "sess-1",
        "--role",
        "user",
        "--kind",
        "feedback",
        "--content",
        "Correction: east side -> west side",
        "--metadata",
        json.dumps(
            {
                "correction": {
                    "contains": "east side",
                    "replace_with": "west side",
                    "reason": "Ledge blocks return",
                }
            }
        ),
        cwd=tmp_path,
    )
    assert "sess-1:evt_000002" in e2.stdout

    added = run_ok(
        "note",
        "add",
        "--session",
        "sess-1",
        "--body",
        "The PokeCenter is on the east side.",
        "--tags",
        "pokemon,route",
        "--source",
        "sess-1:evt_000001",
        "--json",
        cwd=tmp_path,
    )
    note_id = json.loads(added.stdout)["id"]

    listed = run_ok("note", "list", "--status", "unverified", "--json", cwd=tmp_path)
    notes = json.loads(listed.stdout)
    assert [note["id"] for note in notes] == [note_id]
    assert notes[0]["tags"] == ["pokemon", "route"]

    dream = run_ok("dream", "--provider", "scripted", "--json", cwd=tmp_path)
    report = json.loads(dream.stdout)
    run_id = report["run_id"]
    assert report["status"] == "completed"
    assert report["snapshot_id"] == run_id
    assert [stage["name"] for stage in report["stages"]] == ["audit", "consolidate", "curate"]
    assert report["stages"][0]["corrected"] == 1
    assert (tmp_path / ".mem" / "snapshots" / run_id / "MEMORY.md").is_file()
    assert (tmp_path / ".mem" / "runs" / f"{run_id}.json").is_file()

    context = run_ok("context", cwd=tmp_path)
    assert "[[pokemon]]" in context.stdout
    assert "west side" in context.stdout
    assert "east side" not in context.stdout
    assert "lines" in context.stderr and "bytes" in context.stderr

    context_json = json.loads(run_ok("context", "--json", cwd=tmp_path).stdout)
    assert context_json["budget"]["within_budget"] is True
    assert "west side" in context_json["memory_md"]

    status = json.loads(run_ok("status", "--json", cwd=tmp_path).stdout)
    assert status["counts"]["transcripts"] == 2
    assert status["counts"]["sessions"] == 1
    assert status["counts"]["notes"] == 1
    assert status["counts"]["wiki"] >= 1
    assert status["counts"]["runs"] == 1
    assert status["memory"]["within_budget"] is True
    assert status["borges_warning"] is False
    assert status["dangling_links"] == []
    assert status["last_dream_run"]["run_id"] == run_id
    assert status["last_dream_run"]["status"] == "completed"

    rollback = run_ok("rollback", run_id, cwd=tmp_path)
    assert run_id in rollback.stdout
    assert (tmp_path / ".mem" / "MEMORY.md").read_text(encoding="utf-8") == "# Memory Index\n"
    restored_notes = json.loads(run_ok("note", "list", "--json", cwd=tmp_path).stdout)
    assert restored_notes[0]["body"] == "The PokeCenter is on the east side."
    assert restored_notes[0]["status"] == "unverified"
    status_after = json.loads(run_ok("status", "--json", cwd=tmp_path).stdout)
    assert status_after["counts"]["wiki"] == 0
    assert status_after["last_dream_run"]["status"] == "rolled_back"

    search = json.loads(run_ok("search", "PokeCenter", "--json", cwd=tmp_path).stdout)
    assert any(item["doc_id"] == f"note:{note_id}" for item in search)
    assert all(item["layer"] != "transcript" for item in search)

    with_tx = json.loads(
        run_ok(
            "search",
            "PokeCenter",
            "--include-transcripts",
            "--no-expand",
            "--limit",
            "5",
            "--max-tokens",
            "200",
            "--json",
            cwd=tmp_path,
        ).stdout
    )
    assert any(item["layer"] == "transcript" for item in with_tx)


def test_cli_root_flag_positions_and_python_module(tmp_path: Path) -> None:
    other_cwd = tmp_path / "elsewhere"
    target = tmp_path / "target"
    other_cwd.mkdir()
    target.mkdir()

    run_ok("init", cwd=other_cwd, root=target)
    run_ok("init", cwd=other_cwd, root=target, root_after=True)
    assert (target / ".mem").is_dir()
    assert not (other_cwd / ".mem").exists()

    env = os.environ.copy()
    env["PYTHONPATH"] = str(REPO_ROOT / "src")
    proc = subprocess.run(
        [sys.executable, "-m", "mem.cli", "--root", str(target), "status", "--json"],
        cwd=other_cwd,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=60,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    assert json.loads(proc.stdout)["root"] == str(target.resolve())


def test_uv_run_mem_console_script(tmp_path: Path) -> None:
    proc = subprocess.run(
        ["uv", "run", "mem", "--root", str(tmp_path), "init"],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=60,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    assert (tmp_path / ".mem" / "MEMORY.md").is_file()


def test_cli_error_paths_return_nonzero_with_stderr(tmp_path: Path) -> None:
    run_ok("init", cwd=tmp_path)

    bad_json = run_mem(
        "log",
        "s1",
        "--role",
        "user",
        "--kind",
        "message",
        "--content",
        "hi",
        "--metadata",
        "{not-json",
        cwd=tmp_path,
    )
    assert bad_json.returncode != 0
    assert "mem: error:" in bad_json.stderr

    non_object = run_mem(
        "log",
        "s1",
        "--role",
        "user",
        "--kind",
        "message",
        "--content",
        "hi",
        "--metadata",
        "[1, 2]",
        cwd=tmp_path,
    )
    assert non_object.returncode != 0
    assert "JSON object" in non_object.stderr

    bad_role = run_mem(
        "log", "s1", "--role", "robot", "--kind", "message", "--content", "hi", cwd=tmp_path
    )
    assert bad_role.returncode != 0
    assert bad_role.stderr.strip()

    bad_traversal = run_mem(
        "log", "../evil", "--role", "user", "--kind", "message", "--content", "hi", cwd=tmp_path
    )
    assert bad_traversal.returncode != 0
    assert "mem: error:" in bad_traversal.stderr

    missing_rollback = run_mem("rollback", "run-20990101-000000", cwd=tmp_path)
    assert missing_rollback.returncode != 0
    assert "mem: error:" in missing_rollback.stderr

    no_key = run_mem("dream", "--provider", "openai", cwd=tmp_path)
    assert no_key.returncode != 0
    assert "OPENAI_API_KEY" in no_key.stderr

    over_budget = "# Memory Index\n" + "".join(f"- line {i}\n" for i in range(250))
    (tmp_path / ".mem" / "MEMORY.md").write_text(over_budget, encoding="utf-8")
    ctx = run_mem("context", cwd=tmp_path)
    assert ctx.returncode != 0
    assert "over budget" in ctx.stderr
    ctx_json = run_mem("context", "--json", cwd=tmp_path)
    assert ctx_json.returncode != 0
    assert json.loads(ctx_json.stdout)["budget"]["within_budget"] is False

    manifest = tmp_path / ".mem" / "manifest.json"
    manifest.write_text('{"schema_version": 99, "created_at": "x"}', encoding="utf-8")
    bad_schema = run_mem("status", cwd=tmp_path)
    assert bad_schema.returncode != 0
    assert "schema_version" in bad_schema.stderr


def test_cli_dream_failure_leaves_live_store_untouched(tmp_path: Path) -> None:
    run_ok("init", cwd=tmp_path)
    run_ok(
        "log", "s1", "--role", "user", "--kind", "message", "--content", "fact", cwd=tmp_path
    )
    run_ok(
        "note",
        "add",
        "--session",
        "s1",
        "--body",
        "unverified fact",
        "--tags",
        "general",
        cwd=tmp_path,
    )
    before = {
        path.relative_to(tmp_path).as_posix(): path.read_bytes()
        for path in sorted((tmp_path / ".mem").rglob("*"))
        if path.is_file()
    }
    (tmp_path / ".mem" / ".dream.lock").write_text("locked\n", encoding="utf-8")

    locked = run_mem("dream", cwd=tmp_path)
    assert locked.returncode != 0
    assert "lockfile" in locked.stderr

    (tmp_path / ".mem" / ".dream.lock").unlink()
    after = {
        path.relative_to(tmp_path).as_posix(): path.read_bytes()
        for path in sorted((tmp_path / ".mem").rglob("*"))
        if path.is_file()
    }
    assert after == before


def test_cli_prompt_profiles(tmp_path: Path) -> None:
    run_ok("init", cwd=tmp_path)
    minimal = run_ok("prompt", cwd=tmp_path).stdout
    guided = run_ok("prompt", "--profile", "guided", cwd=tmp_path).stdout
    assert "hypotheses" not in minimal
    assert "hypotheses" in guided
    assert "verified" in guided and "unverified" in guided
    payload = json.loads(run_ok("prompt", "--json", cwd=tmp_path).stdout)
    assert payload["profile"] == "minimal"
    assert payload["prompt"] == minimal.rstrip("\n")


def test_cli_import_has_no_eager_demo_or_web_imports(tmp_path: Path) -> None:
    env = os.environ.copy()
    env["PYTHONPATH"] = str(REPO_ROOT / "src")
    proc = subprocess.run(
        [
            sys.executable,
            "-c",
            "import sys, mem.cli; "
            "assert 'mem.demo' not in sys.modules; "
            "assert 'mem.web' not in sys.modules; "
            "print('ok')",
        ],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=60,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    assert proc.stdout.strip() == "ok"

    blocker = """
import importlib.abc
import sys

class _BlockLazyModules(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, path=None, target=None):
        if fullname in {"mem.demo", "mem.web"}:
            raise ModuleNotFoundError(f"No module named {fullname!r}")
        return None

sys.meta_path.insert(0, _BlockLazyModules())
from mem.cli import main

raise SystemExit(main(sys.argv[1:]))
"""
    for command in ("demo", "serve"):
        missing = subprocess.run(
            [sys.executable, "-c", blocker, "--root", str(tmp_path), command],
            cwd=tmp_path,
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=60,
            check=False,
        )
        assert missing.returncode != 0
        assert "mem: error:" in missing.stderr
        assert "Traceback" not in missing.stderr


def test_cli_demo_and_serve_lazy_handlers(tmp_path: Path) -> None:
    shim = """
import json
import sys
import types

demo_mod = types.ModuleType("mem.demo")

def run_demo(root, scenario="all"):
    if scenario == "mt-moon":
        raise RuntimeError("simulated demo assertion failure")
    return {"scenario": scenario, "root": str(root), "sessions": 3, "improved": True}

demo_mod.run_demo = run_demo
sys.modules["mem.demo"] = demo_mod

web_mod = types.ModuleType("mem.web")

def serve(store, host="127.0.0.1", port=8765):
    print(json.dumps({"served": str(store.root), "host": host, "port": port}))

web_mod.serve = serve
sys.modules["mem.web"] = web_mod

from mem.cli import main

raise SystemExit(main(sys.argv[1:]))
"""
    env = os.environ.copy()
    env["PYTHONPATH"] = str(REPO_ROOT / "src")

    def invoke(*args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, "-c", shim, "--root", str(tmp_path), *args],
            cwd=tmp_path,
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=60,
            check=False,
        )

    demo = invoke("demo", "--scenario", "continual-learning", "--json")
    assert demo.returncode == 0, demo.stderr
    payload = json.loads(demo.stdout)
    assert payload["scenario"] == "continual-learning"
    assert payload["improved"] is True

    demo_text = invoke("demo", "--scenario", "all")
    assert demo_text.returncode == 0, demo_text.stderr
    assert "continual-learning" not in demo_text.stdout
    assert "scenario: all" in demo_text.stdout

    failed_demo = invoke("demo", "--scenario", "mt-moon")
    assert failed_demo.returncode != 0
    assert "simulated demo assertion failure" in failed_demo.stderr

    served = invoke("serve", "--host", "127.0.0.1", "--port", "0")
    assert served.returncode == 0, served.stderr
    serve_payload = json.loads(served.stdout)
    assert serve_payload["host"] == "127.0.0.1"
    assert serve_payload["port"] == 0
    assert serve_payload["served"] == str(tmp_path.resolve())

    bad_port = invoke("serve", "--port", "70000")
    assert bad_port.returncode != 0
    assert "--port" in bad_port.stderr
