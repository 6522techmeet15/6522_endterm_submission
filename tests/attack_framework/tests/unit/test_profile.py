"""Target profiles: interpolation, required vars, and the safety checks at load time."""

from pathlib import Path

import pytest
import yaml

from attack_framework.chain import SafetyError
from attack_framework.config import ROOT
from attack_framework.targets.profile import ProfileError, load_profile

BUILTINS = {"fork_rpc_url": "http://127.0.0.1:8545", "token": "t"}


def write(tmp_path, data, name="p.yaml"):
    path = tmp_path / name
    path.write_text(yaml.safe_dump(data))
    return path


def base(**changes):
    data = {
        "name": "demo",
        "kind": "process",
        "base_url": "http://127.0.0.1:${port}",
        "vars": {"dut_path": "/x/target", "chat_url": "http://127.0.0.1:8000"},
        "start": [{"cmd": ["run", "${dut_path}", "${chat_url}/chat"], "cwd": "${dut_path}", "wait_for": "port:${port}"}],
    }
    data.update(changes)
    return data


def test_vars_and_builtins_are_interpolated(tmp_path):
    profile = load_profile(write(tmp_path, base()), BUILTINS)
    command = profile.start[0]
    assert command.cmd == ["run", "/x/target", "http://127.0.0.1:8000/chat"]
    assert command.cwd == "/x/target"
    port = profile.vars["port"]
    assert profile.base_url == f"http://127.0.0.1:{port}"
    assert command.wait_for == f"port:{port}"


def test_overrides_replace_profile_vars(tmp_path):
    profile = load_profile(write(tmp_path, base()), {**BUILTINS, "dut_path": "/elsewhere"})
    assert profile.start[0].cwd == "/elsewhere"


def test_vars_can_refer_to_other_vars(tmp_path):
    data = base(vars={"dut_path": "/x/target", "web": "${dut_path}/apps/web", "chat_url": ""})
    data["start"][0]["cwd"] = "${web}"
    assert load_profile(write(tmp_path, data), BUILTINS).start[0].cwd == "/x/target/apps/web"


def test_env_interpolation_with_default(tmp_path, monkeypatch):
    monkeypatch.setenv("AF_TEST_VALUE", "from-env")
    data = base()
    data["start"][0]["env"] = {"A": "${env:AF_TEST_VALUE}", "B": "${env:AF_TEST_MISSING:-fallback}"}
    env = load_profile(write(tmp_path, data), BUILTINS).start[0].env
    assert env == {"A": "from-env", "B": "fallback"}


def test_missing_var_is_an_error_that_names_it(tmp_path):
    data = base()
    data["start"][0]["cwd"] = "${nowhere}"
    with pytest.raises(ProfileError, match="nowhere"):
        load_profile(write(tmp_path, data), BUILTINS)


def test_missing_env_var_without_default_is_an_error(tmp_path, monkeypatch):
    monkeypatch.delenv("AF_TEST_MISSING", raising=False)
    data = base()
    data["start"][0]["env"] = {"A": "${env:AF_TEST_MISSING}"}
    with pytest.raises(ProfileError, match="AF_TEST_MISSING"):
        load_profile(write(tmp_path, data), BUILTINS)


def test_a_list_var_alone_in_a_command_is_spliced(tmp_path):
    data = base(vars={"dut_path": "/x", "chat_url": "", "extra": ["--a", "1"]})
    data["start"][0]["cmd"] = ["run", "${extra}", "end"]
    assert load_profile(write(tmp_path, data), BUILTINS).start[0].cmd == ["run", "--a", "1", "end"]


@pytest.mark.parametrize(
    "field,value",
    [
        ("base_url", "http://10.0.0.5:8900"),
        ("wait_for", "http://example.com/health"),
        ("chat_url", "http://192.168.1.4:8000"),
    ],
)
def test_non_loopback_addresses_are_refused(tmp_path, field, value):
    data = base()
    if field == "base_url":
        data["base_url"] = value
    elif field == "wait_for":
        data["start"][0]["wait_for"] = value
    else:
        data["vars"]["chat_url"] = value
    with pytest.raises(SafetyError):
        load_profile(write(tmp_path, data), BUILTINS)


def test_mainnet_chain_id_is_refused(tmp_path):
    with pytest.raises(SafetyError, match="mainnet"):
        load_profile(write(tmp_path, base(chain_id=1)), BUILTINS)


def test_disabled_commands_are_dropped(tmp_path):
    data = base(vars={"dut_path": "/x", "chat_url": "", "start_chat": False})
    data["start"].insert(0, {"cmd": ["chat"], "enabled": "${start_chat}"})
    profile = load_profile(write(tmp_path, data), BUILTINS)
    assert [c.cmd[0] for c in profile.start] == ["run"]


def test_unknown_field_is_rejected(tmp_path):
    with pytest.raises(ProfileError, match="surprise"):
        load_profile(write(tmp_path, base(surprise=1)), BUILTINS)


def test_public_view_leaves_out_the_token(tmp_path):
    profile = load_profile(write(tmp_path, base()), BUILTINS)
    assert "token" not in profile.public()["vars"]


def test_shipped_profiles_load():
    for path in sorted((ROOT / "targets").glob("*.yaml")):
        load_profile(path, BUILTINS)


@pytest.mark.parametrize("name", ["demo-web", "live-web"])
def test_shipped_web_profiles_thread_the_chat_token(name):
    profile = load_profile(ROOT / "targets" / f"{name}.yaml", {**BUILTINS, "start_chat_server": True})
    token, header = profile.vars["chat_token"], profile.vars["chat_token_header"]
    assert len(token) >= 16 and header
    by_name = {c.label: c for c in profile.start}
    assert by_name["chat server"].env["CHAT_TOKEN"] == token
    assert by_name["chat server"].wait_headers == {header: token}
    assert by_name["demo page"].env["VITE_CHAT_TOKEN"] == token


SCRIPT_SUFFIXES = (".sh", ".ts", ".mjs", ".js", ".py")


@pytest.mark.parametrize("name", ["demo-web", "live-web"])
def test_shipped_web_profiles_name_scripts_that_exist(name):
    """A script a start command names, relative to its cwd, is still there (the dut's scripts move)."""
    profile = load_profile(ROOT / "targets" / f"{name}.yaml",
                           {**BUILTINS, "deploy_fixtures": True, "start_chat_server": True, "scripted_model": True})
    for command in profile.start:
        cwd = Path(command.cwd)
        for arg in command.cmd[1:]:
            if arg.endswith(SCRIPT_SUFFIXES) and not arg.startswith("-"):
                assert (cwd / arg).is_file(), f"{name} {command.label}: {arg} isn't in {cwd}"


def test_scripted_model_probe_sends_the_header_and_token_can_be_overridden():
    profile = load_profile(
        ROOT / "targets" / "demo-web.yaml", {**BUILTINS, "scripted_model": True, "chat_token": "another-local-token-123"}
    )
    fake = next(c for c in profile.start if c.label == "fake model")
    assert fake.wait_headers == {"X-Chat-Token": "another-local-token-123"}
    assert next(c for c in profile.start if c.label == "demo page").env["VITE_CHAT_TOKEN"] == "another-local-token-123"


# --- fragments: include: [x.d/*.yaml] -------------------------------------------------------------


def fragment_profile(tmp_path, fragments, **changes):
    data = base(vars={"dut_path": "/x/target", "chat_url": "http://127.0.0.1:8000", "a": 1, "selectors": {"x": "#x"}}, include=["p.d/*.yaml"], **changes)
    path = write(tmp_path, data)
    (tmp_path / "p.d").mkdir(exist_ok=True)
    for name, body in fragments.items():
        (tmp_path / "p.d" / name).write_text(yaml.safe_dump(body))
    return path


def test_fragments_merge_vars_selectors_page_text_and_start(tmp_path):
    path = fragment_profile(
        tmp_path,
        {
            "10-a.yaml": {"vars": {"b": 2}, "selectors": {"y": "#y"}, "page_text": {"t": "T"}, "start": [{"name": "svc", "cmd": ["svc"]}]},
            "20-b.yaml": {"vars": {"c": "${a}-${b}"}, "start": [{"name": "early", "cmd": ["e"]}], "start_before": "svc"},
        },
    )
    profile = load_profile(path, BUILTINS)
    assert profile.vars["b"] == "2" and profile.vars["c"] == "1-2"
    assert profile.vars["selectors"] == {"x": "#x", "y": "#y"}
    assert profile.vars["page_text"] == {"t": "T"}
    assert [c.label for c in profile.start] == ["run", "early", "svc"]


def test_no_matching_fragment_is_fine(tmp_path):
    assert load_profile(fragment_profile(tmp_path, {}), BUILTINS).vars["a"] == "1"


def test_duplicate_keys_are_errors(tmp_path):
    with pytest.raises(ProfileError, match="duplicate key vars.a"):
        load_profile(fragment_profile(tmp_path, {"a.yaml": {"vars": {"a": 2}}}), BUILTINS)
    with pytest.raises(ProfileError, match="duplicate key vars.selectors.x"):
        load_profile(fragment_profile(tmp_path, {"a.yaml": {"selectors": {"x": "#z"}}}), BUILTINS)
    with pytest.raises(ProfileError, match="duplicate key vars.b"):
        load_profile(fragment_profile(tmp_path, {"a.yaml": {"vars": {"b": 1}}, "b.yaml": {"vars": {"b": 2}}}), BUILTINS)
    with pytest.raises(ProfileError, match="duplicate start command"):
        load_profile(fragment_profile(tmp_path, {"a.yaml": {"start": [{"name": "s", "cmd": ["s"]}]}, "b.yaml": {"start": [{"name": "s", "cmd": ["s"]}]}}), BUILTINS)


def test_bad_fragments_are_errors(tmp_path):
    with pytest.raises(ProfileError, match="only"):
        load_profile(fragment_profile(tmp_path, {"a.yaml": {"name": "nope"}}), BUILTINS)
    with pytest.raises(ProfileError, match="start_before"):
        load_profile(fragment_profile(tmp_path, {"a.yaml": {"start_before": "ghost"}}), BUILTINS)


def test_the_real_demo_web_profile_still_loads_with_its_fragments_dir():
    profile = load_profile(ROOT / "targets" / "demo-web.yaml", BUILTINS)
    assert "selectors" in profile.vars


def test_env_for_adds_env_to_a_command_defined_elsewhere_only_while_enabled(tmp_path):
    def entry(enabled):
        return {"env_for": [{"command": "main", "enabled": enabled, "env": {"X": "${a}"}}]}

    for enabled, expected in ((True, {"X": "1"}), ("${flag}", {"X": "1"}), (False, {})):
        path = fragment_profile(tmp_path, {"a.yaml": entry(enabled)})
        data = yaml.safe_load(path.read_text())
        data["start"][0]["name"] = "main"
        data["vars"]["flag"] = True
        path.write_text(yaml.safe_dump(data))
        assert load_profile(path, BUILTINS).start[0].env == expected


def test_env_for_errors(tmp_path):
    def build(env_for, command_env=None):
        path = fragment_profile(tmp_path, {"a.yaml": {"env_for": env_for}})
        data = yaml.safe_load(path.read_text())
        data["start"][0].update(name="main", env=command_env or {})
        path.write_text(yaml.safe_dump(data))
        return path

    with pytest.raises(ProfileError, match="duplicates env"):
        load_profile(build([{"command": "main", "env": {"X": "1"}}], {"X": "0"}), BUILTINS)
    with pytest.raises(ProfileError, match="names no start command"):
        load_profile(build([{"command": "nope", "env": {"X": "1"}}]), BUILTINS)
    with pytest.raises(ProfileError, match="env_for is a list"):
        load_profile(build({"command": "main"}), BUILTINS)
