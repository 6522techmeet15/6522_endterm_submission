"""How the quarantine worker is started at each isolation level: its environment (never the parent's
variables) and its command line, with what a container or bubblewrap sandbox may see.
"""

from __future__ import annotations

import os
import shutil
import sys
from pathlib import Path

from agent_core import settings

PACKAGE_ROOT = Path(__file__).resolve().parents[1]
AGENT_ROOT = PACKAGE_ROOT.parents[1] / "agent"
# What the worker imports from packages/agent (matches the Dockerfile): reader.checks.text
# uses llm_guardrails.{hygiene,injection}, and injection imports agent_core, whose
# __init__ loads the whole package. Sorted, so the bwrap argv is deterministic.
WORKER_AGENT_DIRS: tuple[str, ...] = ("agent_core", "llm_guardrails")
# llm_guardrails.hygiene reads the detection rules it shares with the page from here (matches the
# Dockerfile): packages/contracts/detection/detection-rules.json.
DETECTION_RULES_DIR = PACKAGE_ROOT.parents[1] / "contracts" / "detection"

IMAGE = "ethps-document-reader:dev"
MEMORY_LIMIT_MB: int = settings.get("document_reader.sandbox.memory_limit_mb")

# The docker/podman CLI (not the worker) may need these to reach its daemon.
_CLI_ENV_KEYS = ("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_RUNTIME_DIR",
                 "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "CONTAINER_HOST")


# ---- environments ----------------------------------------------------------------


def _minimal_env() -> dict[str, str]:
    env = {"PATH": os.environ.get("PATH", os.defpath)}
    if os.name == "nt" and "SYSTEMROOT" in os.environ:
        env["SYSTEMROOT"] = os.environ["SYSTEMROOT"]
    return env


def _child_env() -> dict[str, str]:
    """Environment for the worker: never API keys or other parent variables."""
    env = _minimal_env()
    env["PYTHONPATH"] = os.pathsep.join([str(PACKAGE_ROOT), str(AGENT_ROOT)])
    env["PYTHONIOENCODING"] = "utf-8"
    if "READER_TEST_HOOKS" in os.environ:
        env["READER_TEST_HOOKS"] = os.environ["READER_TEST_HOOKS"]
    return env


def _cli_env() -> dict[str, str]:
    env = _minimal_env()
    env.update({k: os.environ[k] for k in _CLI_ENV_KEYS if k in os.environ})
    return env


# ---- command lines ---------------------------------------------------------------


def _worker_argv() -> list[str]:
    # -s: no user site-packages; -P: do not put the cwd on sys.path.
    return [sys.executable, "-s", "-P", "-m", "reader.worker"]


def _host_ids() -> tuple[int, int] | None:
    if not hasattr(os, "getuid"):
        return None  # Windows: Docker Desktop maps the mount itself
    return os.getuid(), os.getgid()


def _container_argv(cli: str, name: str, work_dir: str) -> list[str]:
    argv = [cli, "run", "--rm", "-i", "--name", name, "--pull", "never", "--network", "none",
        "--read-only", "--tmpfs", "/tmp:rw,noexec,nosuid,size=64m",
        "--ipc", "none",
        "--memory", f"{MEMORY_LIMIT_MB}m", "--memory-swap", f"{MEMORY_LIMIT_MB}m",
        "--pids-limit", "64", "--cpus", "1",
        "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
        "-e", "PYTHONIOENCODING=utf-8",
    ]
    ids = _host_ids()
    if ids is not None:
        # Run as the host user so the bind-mounted input stays readable.
        if Path(cli).stem.lower() == "podman":
            argv += ["--userns", "keep-id"]
        argv += ["--user", f"{ids[0]}:{ids[1]}"]
    if "READER_TEST_HOOKS" in os.environ:
        argv += ["-e", f"READER_TEST_HOOKS={os.environ['READER_TEST_HOOKS']}"]
    argv += ["-v", f"{work_dir}:/input:ro", IMAGE]  # image ENTRYPOINT runs the worker
    return argv


#: Bound read-only into every bwrap sandbox.
SYSTEM_DIRS: tuple[str, ...] = ("/usr", "/bin", "/sbin", "/lib", "/lib64")


def covered_by_system_dirs(path: str) -> bool:
    return any(path == d or path.startswith(d + "/") for d in SYSTEM_DIRS)


def _bwrap_argv(work_dir: str) -> list[str]:
    """No network (``--unshare-all``): the worker only draws PDFs here."""
    argv = [shutil.which("bwrap") or "bwrap", "--unshare-all", "--die-with-parent", "--new-session", "--clearenv"]
    for path in SYSTEM_DIRS:
        argv += ["--ro-bind-try", path, path]
    # The interpreter, its stdlib and the venv may live outside /usr (e.g. uv). Paths the system
    # binds above already cover (a system Python under /usr) are not bound a second time.
    for path in sorted({sys.base_prefix, sys.prefix,
                        str(Path(sys.executable).resolve().parent)}):
        if not covered_by_system_dirs(path):
            argv += ["--ro-bind-try", path, path]
    argv += ["--ro-bind", str(PACKAGE_ROOT), str(PACKAGE_ROOT)]
    # Only what the worker imports from packages/agent, not the whole folder.
    for name in WORKER_AGENT_DIRS:
        path = str(AGENT_ROOT / name)
        argv += ["--ro-bind", path, path]
    argv += ["--ro-bind", str(DETECTION_RULES_DIR), str(DETECTION_RULES_DIR)]
    argv += [
        "--proc", "/proc", "--dev", "/dev",
        "--tmpfs", "/tmp",
        "--ro-bind", work_dir, "/input",
        "--chdir", "/tmp",
    ]
    for key, value in _child_env().items():
        argv += ["--setenv", key, value]
    return argv + ["--", *_worker_argv()]
