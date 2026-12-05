"""Shell discovery for profile setup tasks launched from PowerShell."""

import importlib.util
from types import SimpleNamespace
from unittest.mock import Mock

from attack_framework.config import ROOT

spec = importlib.util.spec_from_file_location("run_shell", ROOT / "scripts" / "run-shell.py")
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


def test_existing_shell_on_path_wins(monkeypatch):
    monkeypatch.setattr(runner.shutil, "which", lambda name: "/tools/sh")
    assert runner.shell_path() == "/tools/sh"


def test_windows_discovers_git_shell_and_preserves_arguments_and_path(monkeypatch, tmp_path):
    git_root = tmp_path / "Git with spaces"
    shell = git_root / "usr" / "bin" / "sh.exe"
    shell.parent.mkdir(parents=True)
    shell.touch()
    monkeypatch.setattr(runner.sys, "platform", "win32")
    monkeypatch.setattr(runner.shutil, "which", lambda name: str(git_root / "cmd" / "git.exe") if name == "git" else None)
    run = Mock(return_value=SimpleNamespace(returncode=7))
    monkeypatch.setattr(runner.subprocess, "run", run)
    monkeypatch.setenv("PATH", "existing-tools")
    assert runner.main(["script with spaces.sh", "literal argument"]) == 7
    assert run.call_args.args[0] == [str(shell), "script with spaces.sh", "literal argument"]
    assert run.call_args.kwargs["env"]["PATH"] == str(shell.parent) + runner.os.pathsep + "existing-tools"
    assert "shell" not in run.call_args.kwargs


def test_windows_falls_back_to_install_location(monkeypatch, tmp_path):
    shell = tmp_path / "Git" / "usr" / "bin" / "sh.exe"
    shell.parent.mkdir(parents=True)
    shell.touch()
    monkeypatch.setattr(runner.sys, "platform", "win32")
    monkeypatch.setattr(runner.shutil, "which", lambda name: None)
    monkeypatch.setenv("ProgramFiles", str(tmp_path))
    assert runner.shell_path() == str(shell)


def test_missing_shell_reports_install_instructions(monkeypatch, capsys):
    monkeypatch.setattr(runner.sys, "platform", "linux")
    monkeypatch.setattr(runner.shutil, "which", lambda name: None)
    assert runner.main(["script.sh"]) == 1
    assert "No sh found" in capsys.readouterr().err
