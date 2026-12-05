"""Isolation levels and host-side limits: a PDF is drawn in a container or bwrap, else in a plain subprocess (reader/sandbox.py)."""

from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

from reader import sandbox, sandbox_argv, sandbox_exec
from reader.documents.models import RenderResult
from reader.documents.render_client import Drawn, draw, render_job
from reader.models import WorkerResult
from tests.security.document_reader.fixtures.attacks import VISIBLE
from tests.security.document_reader.fixtures.rawpdf import build_pdf

URL_REASON = sandbox.URL_WASM_REASON


def _clean_pdf() -> bytes:
    return build_pdf([f"0 g BT /F1 12 Tf 72 720 Td ({VISIBLE}) Tj ET"])


@pytest.fixture
def temp_dirs(monkeypatch) -> list[Path]:
    """Record every temp dir the sandbox creates."""
    made: list[Path] = []
    real = sandbox._make_temp_dir

    def recording() -> str:
        path = real()
        made.append(Path(path))
        return path

    monkeypatch.setattr(sandbox, "_make_temp_dir", recording)
    return made


@pytest.fixture(autouse=True)
def _fresh_level_cache():
    sandbox._level_cache.clear()
    yield
    sandbox._level_cache.clear()


@pytest.fixture
def force_subprocess(monkeypatch):
    monkeypatch.setenv("READER_ISOLATION", "subprocess")


@pytest.fixture
def test_hooks(monkeypatch):
    monkeypatch.setenv("READER_TEST_HOOKS", "1")


def _ids(result: WorkerResult) -> list[str]:
    return [f.id for f in result.findings]


# ---- level selection ----------------------------------------------------------


_REAL_SELF_TEST = sandbox._self_test


def _fake_availability(monkeypatch, *, container: bool, bwrap: bool) -> None:
    sandbox._level_cache.clear()  # availability changed; drop the 60 s cache
    monkeypatch.setattr(sandbox, "_container_cli", lambda: "docker" if container else None)
    monkeypatch.setattr(sandbox, "_bwrap_available", lambda: bwrap)
    monkeypatch.setattr(sandbox, "_self_test", lambda level: True)


# ---- I6: a level is used only after a real self-test passes ---------------------


def test_level_whose_self_test_fails_is_skipped(monkeypatch):
    _fake_availability(monkeypatch, container=True, bwrap=True)
    tested: list[str] = []

    def self_test(level):
        tested.append(level)
        return level == "bwrap"

    monkeypatch.setattr(sandbox, "_self_test", self_test)
    monkeypatch.delenv("READER_ISOLATION", raising=False)
    assert sandbox.detect_level() == "bwrap"
    assert tested == ["container", "bwrap"]
    sandbox._level_cache.clear()
    monkeypatch.setattr(sandbox, "_self_test", lambda level: False)
    assert sandbox.detect_level() == "subprocess"


def _render_line(status: str = "unreadable") -> bytes:
    return RenderResult(status=status).model_dump_json().encode()  # type: ignore[arg-type]


@pytest.mark.parametrize("outcome, ok", [
    (("ok", _render_line() + b"\n"), True),
    (("ok", _render_line("ok")), False),
    (("ok", _render_line() + b"\n" + _render_line()), False),
    (("ok", b"not json"), False),
    (("timeout", b""), False),
    (("error", b""), False),
])
def test_self_test_needs_one_unreadable_line_within_10_s(monkeypatch, outcome, ok):
    monkeypatch.setattr(sandbox, "_container_cli", lambda: "/usr/bin/docker")
    monkeypatch.setattr(sandbox, "_quiet_ok", lambda *a, **k: True)
    seen = {}

    def execute(argv, env, job_bytes, cwd, on_abort=None, rlimits=True, timeout=None):
        seen.update(argv=argv, job=job_bytes, timeout=timeout)
        return outcome

    monkeypatch.setattr(sandbox, "_execute", execute)
    for level in ("container", "bwrap"):
        assert sandbox._self_test(level) is ok
        assert seen["job"] == b'{"kind": "none"}'
        assert seen["timeout"] == 10


def test_detect_prefers_strongest(monkeypatch):
    monkeypatch.delenv("READER_ISOLATION", raising=False)
    _fake_availability(monkeypatch, container=True, bwrap=True)
    assert sandbox.detect_level() == "container"
    _fake_availability(monkeypatch, container=False, bwrap=True)
    assert sandbox.detect_level() == "bwrap"
    _fake_availability(monkeypatch, container=False, bwrap=False)
    assert sandbox.detect_level() == "subprocess"


def test_env_may_force_weaker_level(monkeypatch):
    _fake_availability(monkeypatch, container=True, bwrap=True)
    monkeypatch.setenv("READER_ISOLATION", "bwrap")
    assert sandbox.detect_level() == "bwrap"
    monkeypatch.setenv("READER_ISOLATION", "subprocess")
    assert sandbox.detect_level() == "subprocess"


def test_env_cannot_force_stronger_unavailable_level(monkeypatch):
    _fake_availability(monkeypatch, container=False, bwrap=False)
    monkeypatch.setenv("READER_ISOLATION", "container")
    assert sandbox.detect_level() == "subprocess"
    _fake_availability(monkeypatch, container=False, bwrap=True)
    assert sandbox.detect_level() == "bwrap"


def test_unknown_env_value_is_ignored(monkeypatch):
    _fake_availability(monkeypatch, container=True, bwrap=True)
    monkeypatch.setenv("READER_ISOLATION", "none")
    assert sandbox.detect_level() == "container"


def test_a_failed_self_test_and_the_weaker_level_are_logged_once(monkeypatch, caplog):
    # #353: dropping to a weaker isolation level is never silent, and is said once, not every 60 s.
    _fake_availability(monkeypatch, container=True, bwrap=False)
    monkeypatch.delenv("READER_ISOLATION", raising=False)
    monkeypatch.setattr(sandbox, "_quiet_ok", lambda *a, **k: True)
    monkeypatch.setattr(sandbox, "_execute", lambda *a, **k: ("timeout", b""))
    monkeypatch.setattr(sandbox, "_self_test", _REAL_SELF_TEST)
    with caplog.at_level("WARNING", logger="reader.sandbox"):
        assert sandbox.detect_level() == "subprocess"
    assert "container self-test failed (timeout)" in caplog.text
    assert "drawn at the subprocess level" in caplog.text
    caplog.clear()
    later = sandbox.time.monotonic() + sandbox.LEVEL_CACHE_S + 1
    monkeypatch.setattr(sandbox.time, "monotonic", lambda: later)
    monkeypatch.setattr(sandbox, "_self_test", lambda level: False)
    with caplog.at_level("WARNING", logger="reader.sandbox"):
        assert sandbox.detect_level() == "subprocess"
    assert "drawn at" not in caplog.text  # same level as before: not said again


def test_a_self_test_that_raises_logs_its_class(monkeypatch, caplog):
    monkeypatch.setattr(sandbox, "_container_cli", lambda: "/usr/bin/docker")
    monkeypatch.setattr(sandbox, "_quiet_ok", lambda *a, **k: True)

    def execute(*a, **k):
        raise OSError("/home/someone/secret")

    monkeypatch.setattr(sandbox, "_execute", execute)
    with caplog.at_level("WARNING", logger="reader.sandbox"):
        assert sandbox._self_test("container") is False
    assert "container self-test raised OSError" in caplog.text and "secret" not in caplog.text


def test_a_forced_weaker_level_is_not_a_warning(monkeypatch, caplog):
    _fake_availability(monkeypatch, container=True, bwrap=True)
    monkeypatch.setenv("READER_ISOLATION", "subprocess")
    with caplog.at_level("WARNING", logger="reader.sandbox"):
        assert sandbox.detect_level() == "subprocess"
    assert caplog.text == ""


def test_detect_level_is_cached(monkeypatch):
    monkeypatch.delenv("READER_ISOLATION", raising=False)
    calls = []
    monkeypatch.setattr(sandbox, "_container_cli", lambda: calls.append(1) or None)
    monkeypatch.setattr(sandbox, "_bwrap_available", lambda: False)
    assert sandbox.detect_level() == "subprocess"
    assert sandbox.detect_level() == "subprocess"
    assert len(calls) == 1
    later = sandbox.time.monotonic() + sandbox.LEVEL_CACHE_S + 1
    monkeypatch.setattr(sandbox.time, "monotonic", lambda: later)
    sandbox.detect_level()
    assert len(calls) == 2


def test_detect_level_cache_respects_env(monkeypatch):
    _fake_availability(monkeypatch, container=True, bwrap=True)
    monkeypatch.delenv("READER_ISOLATION", raising=False)
    assert sandbox.detect_level() == "container"
    monkeypatch.setenv("READER_ISOLATION", "subprocess")
    assert sandbox.detect_level() == "subprocess"


def test_child_env_is_minimal(monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "synthetic-not-a-key")
    monkeypatch.setenv("SOME_OTHER_VAR", "x")
    monkeypatch.delenv("READER_TEST_HOOKS", raising=False)
    env = sandbox_argv._child_env()
    assert "ANTHROPIC_API_KEY" not in env
    assert "SOME_OTHER_VAR" not in env
    assert "READER_TEST_HOOKS" not in env
    assert env["PYTHONIOENCODING"] == "utf-8"
    parts = env["PYTHONPATH"].split(os.pathsep)
    assert str(sandbox_argv.PACKAGE_ROOT) in parts
    assert str(sandbox_argv.AGENT_ROOT) in parts
    allowed = {"PATH", "SYSTEMROOT", "PYTHONPATH", "PYTHONIOENCODING"}
    assert set(env) <= allowed
    monkeypatch.setenv("READER_TEST_HOOKS", "1")
    assert sandbox_argv._child_env()["READER_TEST_HOOKS"] == "1"


# ---- running a PDF job -----------------------------------------------------------


def test_at_the_subprocess_level_the_worker_is_a_plain_process(force_subprocess, temp_dirs, monkeypatch):
    seen = {}

    def execute(argv, env, job_bytes, cwd, on_abort=None, rlimits=True, timeout=None):
        seen.update(argv=argv, env=env, job=job_bytes, cwd=cwd, rlimits=rlimits)
        return "error", b""

    monkeypatch.setattr(sandbox, "_execute", execute)
    monkeypatch.setenv("SECRET_API_KEY", "never-passed")
    assert sandbox.run_worker({**render_job(), "path": "/etc/passwd"}, _clean_pdf())[:2] == ("subprocess", "error")
    job = __import__("json").loads(seen["job"])
    assert seen["argv"] == sandbox_argv._worker_argv() and seen["rlimits"] is True
    assert seen["env"] == sandbox_argv._child_env() and "SECRET_API_KEY" not in seen["env"]
    # The worker reads the host's temp copy, never a caller-given path; the copy is removed afterwards.
    assert (job["isolation"], job["kind"]) == ("subprocess", "pdf")
    assert job["path"] == os.path.join(seen["cwd"], sandbox.INPUT_NAME)
    assert temp_dirs and not any(p.exists() for p in temp_dirs)


def test_the_real_worker_draws_a_pdf_at_the_subprocess_level(force_subprocess, temp_dirs):
    drawn = draw(_clean_pdf())
    assert isinstance(drawn, Drawn) and drawn.isolation == "subprocess"
    assert drawn.pages and drawn.words
    assert temp_dirs and not any(p.exists() for p in temp_dirs)


def test_a_block_at_the_subprocess_level_is_labelled_subprocess(force_subprocess):
    from reader.documents.pipeline import check_pdf
    result = check_pdf(b"%PDF-")
    assert result.verdict == "REJECT" and result.isolation == "subprocess"


@pytest.fixture
def fake_bwrap(monkeypatch):
    """The bwrap level, with the worker's command line swapped by each test (no bubblewrap needed)."""
    _fake_availability(monkeypatch, container=False, bwrap=True)
    monkeypatch.delenv("READER_ISOLATION", raising=False)

    def use(code: str) -> None:
        monkeypatch.setattr(sandbox, "_bwrap_argv", lambda work_dir: [sys.executable, "-c", code])
    return use


def test_output_that_is_not_one_good_line_blocks(fake_bwrap):
    for code in ("print('not json')", "print('{}'); print('{}')", "import sys; sys.exit(3)"):
        fake_bwrap(code)
        found = draw(_clean_pdf())
        assert (found.id, found.step) == ("not_opened", "draw_pages")


def test_oversized_output_blocks(fake_bwrap, monkeypatch):
    monkeypatch.setattr(sandbox_exec, "MAX_OUTPUT_BYTES", 1000)
    fake_bwrap("import sys; sys.stdout.write('x' * 5000)")
    assert sandbox.run_worker(render_job(), _clean_pdf())[1] == "oversize"
    assert draw(_clean_pdf()).id == "not_opened"


def test_timeout_blocks_and_cleans_up(fake_bwrap, temp_dirs, monkeypatch):
    # A 1s limit instead of the real 30s. _execute's default timeout is bound when it is defined.
    execute = sandbox._execute
    monkeypatch.setattr(sandbox, "_execute", lambda *a, **k: execute(*a, **{**k, "timeout": 1}))
    fake_bwrap("import time; time.sleep(5)")
    assert sandbox.run_worker(render_job(), _clean_pdf())[1] == "timeout"
    assert temp_dirs and not any(p.exists() for p in temp_dirs)


def test_the_job_names_the_level_and_input_never_the_caller(fake_bwrap, monkeypatch):
    seen = {}

    def execute(argv, env, job_bytes, cwd, on_abort=None, rlimits=True, timeout=None):
        seen.update(job=job_bytes, rlimits=rlimits)
        return "error", b""

    monkeypatch.setattr(sandbox, "_execute", execute)
    sandbox.run_worker({**render_job(), "isolation": "container", "path": "/etc/passwd"}, _clean_pdf())
    job = __import__("json").loads(seen["job"])
    assert (job["isolation"], job["path"], job["kind"], seen["rlimits"]) == ("bwrap", "/input/input.pdf", "pdf", True)


def test_url_job_refused_without_wasm(force_subprocess, monkeypatch):
    monkeypatch.setattr(sandbox.wasm, "available", lambda: False)  # no wasm parser
    result = sandbox.run_job({"kind": "url", "url": "https://example.invalid/x"}, None)
    assert result.verdict == "REJECT"
    assert [f.reason for f in result.findings] == [URL_REASON]
    assert result.isolation == "wasm"


def test_run_job_takes_typed_links_only(force_subprocess):
    for job in ({"kind": "zip"}, {"kind": "pdf"}, {"kind": "picture"}):
        result = sandbox.run_job(job, b"PK")
        assert result.verdict == "REJECT" and _ids(result) == ["worker_error"]


# ---- the real levels (skipped where unavailable) --------------------------------


@pytest.mark.skipif(sandbox._container_cli() is None,
                    reason="docker/podman with image ethps-document-reader:dev not available")
def test_container_level(monkeypatch, temp_dirs):
    monkeypatch.delenv("READER_ISOLATION", raising=False)
    drawn = draw(_clean_pdf())
    assert isinstance(drawn, Drawn) and drawn.isolation == "container"
    assert " ".join(w.text for w in drawn.words) == VISIBLE
    assert not any(p.exists() for p in temp_dirs)


@pytest.mark.skipif(not sandbox._bwrap_available(), reason="bubblewrap not available")
def test_bwrap_level(monkeypatch, temp_dirs):
    monkeypatch.setenv("READER_ISOLATION", "bwrap")
    drawn = draw(_clean_pdf())
    assert isinstance(drawn, Drawn) and drawn.isolation == "bwrap"
    assert " ".join(w.text for w in drawn.words) == VISIBLE
    assert not any(p.exists() for p in temp_dirs)


@pytest.mark.skipif(not sandbox._bwrap_available(), reason="bubblewrap not available")
def test_worker_crash_and_debug_hooks_under_bwrap(monkeypatch, test_hooks):
    monkeypatch.setenv("READER_ISOLATION", "bwrap")
    assert sandbox.run_worker({**render_job(), "debug_crash": True}, _clean_pdf())[1] == "error"
    monkeypatch.delenv("READER_TEST_HOOKS")
    sandbox._level_cache.clear()
    assert sandbox.run_worker({**render_job(), "debug_crash": True}, _clean_pdf())[1] == "ok"


# ---- command lines (built, never executed) --------------------------------------


def _pairs(argv: list[str]) -> list[tuple[str, str]]:
    return list(zip(argv, argv[1:]))


def _container(monkeypatch, cli: str = "/usr/bin/docker", ids=(1000, 1000)):
    monkeypatch.setattr(sandbox_argv, "_host_ids", lambda: ids)
    return sandbox_argv._container_argv(cli, "reader-x", "/tmp/reader-abc")


def test_container_argv_pdf(monkeypatch):
    argv = _container(monkeypatch)
    pairs = _pairs(argv)
    assert ("--network", "none") in pairs
    assert "--read-only" in argv
    assert ("--cap-drop", "ALL") in pairs
    assert ("--security-opt", "no-new-privileges") in pairs
    assert ("--pids-limit", "64") in pairs
    assert ("--memory", "512m") in pairs
    assert ("--pull", "never") in pairs
    assert ("--ipc", "none") in pairs
    assert ("--tmpfs", "/tmp:rw,noexec,nosuid,size=64m") in pairs
    assert ("-v", "/tmp/reader-abc:/input:ro") in pairs
    assert ("--user", "1000:1000") in pairs
    assert "--userns" not in argv
    assert argv[-1] == sandbox_argv.IMAGE


def test_container_argv_podman_keeps_id(monkeypatch):
    pairs = _pairs(_container(monkeypatch, cli="/usr/bin/podman"))
    assert ("--userns", "keep-id") in pairs
    assert ("--user", "1000:1000") in pairs


def test_container_argv_without_host_ids(monkeypatch):
    assert "--user" not in _container(monkeypatch, ids=None)


def _bwrap() -> list[str]:
    return sandbox_argv._bwrap_argv("/tmp/reader-abc")


def _binds(argv: list[str]) -> list[tuple[str, str, str]]:
    flags = ("--bind", "--bind-try", "--ro-bind", "--ro-bind-try")
    return [(argv[i], argv[i + 1], argv[i + 2])
            for i in range(len(argv) - 2) if argv[i] in flags]


def test_bwrap_argv_pdf():
    argv = _bwrap()
    assert "--unshare-all" in argv
    assert "--share-net" not in argv
    assert "--clearenv" in argv
    binds = _binds(argv)
    assert binds and all(flag.startswith("--ro-bind") for flag, _, _ in binds)
    assert ("--ro-bind", "/tmp/reader-abc", "/input") in binds
    agent = sandbox_argv.AGENT_ROOT
    assert sandbox_argv.WORKER_AGENT_DIRS == ("agent_core", "llm_guardrails")
    agent_binds = [b for b in binds if b[1].startswith(str(agent))]
    assert agent_binds == [("--ro-bind", str(agent / name), str(agent / name))
                           for name in ("agent_core", "llm_guardrails")]
    assert not any(src == str(agent) for _, src, _ in binds)
    assert ("--tmpfs", "/tmp") in _pairs(argv)
    assert argv[argv.index("--") + 1:] == sandbox_argv._worker_argv()


def test_bwrap_argv_is_deterministic():
    assert _bwrap() == _bwrap()
    interp = {sandbox.sys.base_prefix, sandbox.sys.prefix,
              str(Path(sandbox.sys.executable).resolve().parent)}
    srcs = [src for _, src, _ in _binds(_bwrap())]
    # Interpreter paths outside the system dirs are bound once each, in sorted order.
    extra = sorted(p for p in interp if not sandbox_argv.covered_by_system_dirs(p))
    assert [s for s in srcs if s in extra] == extra
    # Every interpreter path is reachable, whether bound itself or under a system dir.
    assert all(any(p == s or p.startswith(s + "/") for s in srcs) for p in interp)


def test_bwrap_argv_does_not_bind_a_system_python_twice(monkeypatch):
    monkeypatch.setattr(sandbox.sys, "base_prefix", "/usr")
    monkeypatch.setattr(sandbox.sys, "prefix", "/opt/venv")
    srcs = [src for _, src, _ in _binds(_bwrap())]
    assert srcs.count("/usr") == 1 and "/opt/venv" in srcs


# ---- input permissions and container cleanup ----------------------------------------


def _fake_container(monkeypatch) -> list[list[str]]:
    kills: list[list[str]] = []
    monkeypatch.setattr(sandbox, "_container_cli", lambda: "/usr/bin/docker")
    monkeypatch.setattr(sandbox, "_self_test", lambda level: True)
    monkeypatch.delenv("READER_ISOLATION", raising=False)
    monkeypatch.setattr(sandbox, "_quiet_ok",
                        lambda argv, env=None: kills.append(argv) or True)
    return kills


def test_input_opened_for_the_sandbox(monkeypatch):
    opened = []
    monkeypatch.setattr(sandbox, "_open_for_sandbox", lambda d, f: opened.append((d, f)))
    monkeypatch.setattr(sandbox, "_execute", lambda *a, **k: ("error", b""))
    _fake_container(monkeypatch)
    sandbox.run_worker(render_job(), _clean_pdf())
    assert len(opened) == 1


@pytest.mark.skipif(os.name == "nt", reason="POSIX permission bits")
def test_open_for_sandbox_sets_modes(tmp_path):
    work = tmp_path / "w"
    work.mkdir(mode=0o700)
    data = work / "input.pdf"
    data.write_bytes(b"x")
    data.chmod(0o600)
    sandbox._open_for_sandbox(str(work), str(data))
    assert work.stat().st_mode & 0o777 == 0o755
    assert data.stat().st_mode & 0o777 == 0o644


@pytest.mark.parametrize("status", ["oversize", "error", "timeout", "raise"])
def test_container_killed_on_every_abnormal_path(monkeypatch, status):
    kills = _fake_container(monkeypatch)

    def fake_execute(*args, **kwargs):
        if status == "raise":
            raise OSError("synthetic failure")
        return status, b""

    monkeypatch.setattr(sandbox, "_execute", fake_execute)
    level, outcome, _ = sandbox.run_worker(render_job(), _clean_pdf())
    assert level == "container" and outcome == ("error" if status == "raise" else status)
    assert any(argv[1] == "kill" for argv in kills), kills


def test_container_not_killed_after_clean_exit(monkeypatch):
    kills = _fake_container(monkeypatch)
    monkeypatch.setattr(sandbox, "_execute", lambda *a, **k: ("ok", _render_line()))
    assert sandbox.run_worker(render_job(), _clean_pdf()) == ("container", "ok", _render_line())
    assert not any(argv[1] == "kill" for argv in kills)


# ---- POSIX limits (issue #13: macOS refuses RLIMIT_AS) ---------------------------


@pytest.mark.skipif(os.name == "nt", reason="POSIX resource limits")
@pytest.mark.parametrize(("platform", "expect_as"), [("linux", True), ("darwin", False)])
def test_posix_limits_per_platform(monkeypatch, platform, expect_as):
    import resource

    calls = []
    monkeypatch.setattr(sandbox.sys, "platform", platform)
    monkeypatch.setattr(resource, "setrlimit", lambda which, limits: calls.append(which))
    sandbox_exec._posix_limits()
    assert resource.RLIMIT_CPU in calls  # the CPU limit is always set
    assert (resource.RLIMIT_AS in calls) is expect_as
