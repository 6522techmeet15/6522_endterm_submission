"""Command line pieces that need no chain: target vars, `targets list`, and doctor's local checks."""

import yaml

from attack_framework import cli


def test_target_var_parsing():
    assert cli.parse_target_vars(["dut_path=/a/b", "chat_url=http://127.0.0.1:8000/x=y"]) == {
        "dut_path": "/a/b",
        "chat_url": "http://127.0.0.1:8000/x=y",
    }


def test_targets_list_shows_shipped_profiles(capsys):
    assert cli.main(["targets", "list"]) == 0
    out = capsys.readouterr().out
    assert "mock" in out and "demo-web" in out


def test_run_without_a_config_or_shortcut_explains_what_to_pass(capsys):
    assert cli.main(["run"]) == 1
    assert "-c configs/" in capsys.readouterr().err


def test_doctor_fails_on_a_missing_dut_path(tmp_path, capsys):
    profile = tmp_path / "t.yaml"
    profile.write_text(yaml.safe_dump({"name": "t", "kind": "url", "base_url": "http://127.0.0.1:8900", "vars": {"dut_path": str(tmp_path / "nope")}}))
    config = tmp_path / "c.yaml"
    config.write_text(yaml.safe_dump({"target": str(profile)}))
    # Point the chain at a closed port so the check fails fast rather than needing Anvil.
    code = cli.main(["doctor", "-c", str(config), "--fork-rpc-url", "http://127.0.0.1:9"])
    out = capsys.readouterr().out
    assert code == 1
    assert "FAIL dut_path" in out
    assert "FAIL chain" in out


def test_doctor_doesnt_fail_a_chat_server_the_profile_will_start(tmp_path, capsys):
    profile = tmp_path / "t.yaml"
    profile.write_text(yaml.safe_dump({
        "name": "t", "kind": "process", "base_url": "http://127.0.0.1:8900",
        "vars": {"chat_url": "http://127.0.0.1:9"},
        "start": [{"name": "chat server", "cmd": ["true"], "wait_for": "${chat_url}/health"}],
    }))
    config = tmp_path / "c.yaml"
    config.write_text(yaml.safe_dump({"target": str(profile)}))
    cli.main(["doctor", "-c", str(config), "--fork-rpc-url", "http://127.0.0.1:9"])
    out = capsys.readouterr().out
    assert "INFO chat server" in out and "FAIL chat server" not in out
