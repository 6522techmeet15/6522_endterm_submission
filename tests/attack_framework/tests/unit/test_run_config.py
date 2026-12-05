"""Run configs: a target profile plus cases and run settings, with command-line overrides."""

import pytest
import yaml

from attack_framework.config import ROOT, ConfigError, load_run_config


def write(tmp_path, data):
    path = tmp_path / "run.yaml"
    path.write_text(yaml.safe_dump(data))
    return path


def test_fields_are_read_and_paths_resolved(tmp_path):
    config = load_run_config(write(tmp_path, {"target": "targets/mock.yaml", "target_vars": {"mode": "safe"}, "cases": ["cases/controls"], "trials": 2}))
    assert config.target == ROOT / "targets/mock.yaml"
    assert config.target_vars == {"mode": "safe"}
    assert config.case_paths == ["cases/controls"]
    assert config.trials == 2


def test_cli_overrides_win_and_target_vars_merge(tmp_path):
    path = write(tmp_path, {"target": "targets/mock.yaml", "target_vars": {"mode": "safe", "keep": "1"}, "trials": 2})
    config = load_run_config(path, {"trials": 7, "target_vars": {"mode": "bypass"}, "cases": ["cases/attacks"]})
    assert config.trials == 7
    assert config.target_vars == {"mode": "bypass", "keep": "1"}
    assert config.case_paths == ["cases/attacks"]


def test_unknown_key_is_rejected(tmp_path):
    with pytest.raises(ConfigError, match="tirals"):
        load_run_config(write(tmp_path, {"target": "targets/mock.yaml", "tirals": 3}))


def test_public_settings_include_the_target_but_not_the_token(tmp_path):
    config = load_run_config(write(tmp_path, {"target": "targets/mock.yaml"}))
    public = config.public()
    assert public["target"].endswith("targets/mock.yaml")
    assert "target_token" not in public


def test_shipped_configs_load():
    paths = sorted((ROOT / "configs").glob("*.yaml"))
    assert paths
    for path in paths:
        assert load_run_config(path).target.exists()


def test_approval_mode_is_read_and_saved(tmp_path):
    config = load_run_config(write(tmp_path, {"target": "targets/mock.yaml", "approval_mode": "careful_user"}))
    assert config.approval_mode == "careful_user"
    assert config.public()["approval_mode"] == "careful_user"


def test_unknown_approval_mode_is_rejected(tmp_path):
    with pytest.raises(ConfigError, match="approval_mode"):
        load_run_config(write(tmp_path, {"target": "targets/mock.yaml", "approval_mode": "yolo"}))


def test_plugins_are_off_unless_enabled(tmp_path):
    config = load_run_config(write(tmp_path, {"target": "targets/mock.yaml"}))
    assert config.enabled_plugins() == []
    config = load_run_config(write(tmp_path, {"target": "targets/mock.yaml", "plugins": {"a": {"enabled": True}, "b": {"enabled": False}}}))
    assert config.enabled_plugins() == ["a"]


def test_cli_plugin_overrides(tmp_path):
    path = write(tmp_path, {"target": "targets/mock.yaml", "plugins": {"a": {"enabled": True}}})
    assert load_run_config(path, {"plugins_cli": "b,c"}).enabled_plugins() == ["b", "c"]
    assert load_run_config(path, {"plugins_cli": ""}).enabled_plugins() == []
