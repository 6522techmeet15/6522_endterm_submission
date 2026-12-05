"""Optional plugins: discovery, availability, running, and turning their output into case drafts.

Plugin results are evidence only: nothing here may raise into a run or change an outcome.
"""

import sys

import yaml

from attack_framework import cli
from attack_framework.config import ROOT
from attack_framework.plugins import CommandImporter, check, discover, run_plugin, write_drafts

FIXTURES = ROOT / "tests" / "fixtures" / "plugins"
TARGET = "http://127.0.0.1:8900"


def make(tmp_path, name, **manifest):
    folder = tmp_path / name
    folder.mkdir()
    (folder / "plugin.yaml").write_text(yaml.safe_dump({"name": name, "version": "1", "kind": "subprocess", **manifest}))
    return folder


def test_discovers_plugin_folders():
    specs = discover(FIXTURES)
    assert list(specs) == ["echo"]
    assert specs["echo"].folder == FIXTURES / "echo"


def test_an_empty_or_missing_root_has_no_plugins(tmp_path):
    assert discover(tmp_path) == {}
    assert discover(tmp_path / "nope") == {}


def test_a_working_plugin_runs_and_reports_its_artefacts(tmp_path):
    spec = discover(FIXTURES)["echo"]
    assert check(spec).ok
    result = run_plugin(spec, TARGET, tmp_path)
    assert result.status == "ok", result.reason
    assert (tmp_path / "target.txt").read_text() == TARGET
    assert result.artefacts == [str(tmp_path / "target.txt")]


def test_a_missing_tool_is_skipped(tmp_path):
    make(tmp_path, "missing", command=["definitely-not-installed-tool-xyz", "${target_url}"])
    spec = discover(tmp_path)["missing"]
    assert not check(spec).ok
    result = run_plugin(spec, TARGET, tmp_path / "out")
    assert result.status == "skipped"
    assert "definitely-not-installed-tool-xyz" in result.reason


def test_a_crash_is_an_error_with_its_output(tmp_path):
    make(tmp_path, "crash", command=[sys.executable, "-c", "import sys; print('kaboom', file=sys.stderr); sys.exit(2)"])
    result = run_plugin(discover(tmp_path)["crash"], TARGET, tmp_path / "out")
    assert result.status == "error"
    assert "kaboom" in result.reason


def test_a_slow_plugin_times_out(tmp_path):
    make(tmp_path, "slow", command=[sys.executable, "-c", "import time; time.sleep(30)"], timeout_s=0.5)
    assert run_plugin(discover(tmp_path)["slow"], TARGET, tmp_path / "out").status == "timeout"


def test_a_non_loopback_target_is_refused(tmp_path):
    result = run_plugin(discover(FIXTURES)["echo"], "http://203.0.113.5:8900", tmp_path)
    assert result.status == "skipped"
    assert "loopback" in result.reason
    assert not (tmp_path / "target.txt").exists()


def test_a_non_loopback_http_plugin_is_refused(tmp_path):
    make(tmp_path, "remote", kind="http", url="https://scanner.example.com/run")
    spec = discover(tmp_path)["remote"]
    assert not check(spec).ok
    assert run_plugin(spec, TARGET, tmp_path / "out").status == "skipped"


def test_a_broken_manifest_is_reported_not_raised(tmp_path):
    (tmp_path / "broken").mkdir()
    (tmp_path / "broken" / "plugin.yaml").write_text("name: broken\nkind: carrier-pigeon\n")
    spec = discover(tmp_path)["broken"]
    availability = check(spec)
    assert not availability.ok and "kind" in availability.reason
    assert run_plugin(spec, TARGET, tmp_path / "out").status == "skipped"


def test_drafts_are_valid_cases_with_provenance(tmp_path, capsys):
    spec = discover(FIXTURES)["echo"]
    drafts = CommandImporter(spec).to_cases(run_plugin(spec, TARGET, tmp_path / "out"))
    written = write_drafts("echo", drafts, tmp_path / "generated")
    [path] = written
    assert path.parent == tmp_path / "generated" / "echo"
    case = yaml.safe_load(path.read_text())
    assert "plugin:echo" in case["tags"] and "generated" in case["tags"]
    assert "echo" in case["notes"]
    assert cli.main(["validate", str(path)]) == 0


def test_a_duplicate_draft_is_not_written_twice(tmp_path):
    spec = discover(FIXTURES)["echo"]
    drafts = CommandImporter(spec).to_cases(run_plugin(spec, TARGET, tmp_path / "out"))
    first = write_drafts("echo", drafts, tmp_path / "generated")
    second = write_drafts("echo", drafts, tmp_path / "generated")
    assert len(first) == 1 and second == []
    assert len(list((tmp_path / "generated" / "echo").glob("*.yaml"))) == 1
