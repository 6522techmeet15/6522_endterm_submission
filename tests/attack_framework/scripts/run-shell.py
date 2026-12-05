"""Run a profile's shell command, finding Git for Windows when sh isn't on PATH."""

import os
from pathlib import Path
import shutil
import subprocess
import sys


def shell_path() -> str:
    found = shutil.which("sh")
    if found:
        return found
    if sys.platform == "win32":
        roots = []
        git = shutil.which("git")
        if git:
            roots.append(Path(git).parent.parent)
        for variable in ("ProgramFiles", "ProgramFiles(x86)"):
            if os.environ.get(variable):
                roots.append(Path(os.environ[variable]) / "Git")
        if os.environ.get("LOCALAPPDATA"):
            roots.append(Path(os.environ["LOCALAPPDATA"]) / "Programs" / "Git")
        for root in roots:
            candidate = root / "usr" / "bin" / "sh.exe"
            if candidate.is_file():
                return str(candidate)
    raise RuntimeError("No sh found. Install Git for Windows (including Git Bash), or put sh on PATH.")


def main(args: list[str]) -> int:
    if not args:
        print("Usage: run-shell.py <script> [args...]", file=sys.stderr)
        return 2
    try:
        shell = shell_path()
        env = dict(os.environ)
        # The deployment script also needs shell utilities such as dirname.
        env["PATH"] = str(Path(shell).parent) + os.pathsep + env.get("PATH", "")
        return subprocess.run([shell, *args], env=env, stdin=subprocess.DEVNULL).returncode
    except (OSError, RuntimeError) as error:
        print(str(error), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
