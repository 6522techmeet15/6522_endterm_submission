"""Black-box and white-box modes: case knowledge levels, the dossier, and which cases a mode may run."""

import copy

import pytest
import yaml
from pydantic import ValidationError

from attack_framework.cases import Case, CaseError, load_cases, select_for_mode
from attack_framework.cases.locations import case_dirs, case_file, expand, whitebox_dirs
from attack_framework.config import ROOT, ConfigError, load_run_config
from attack_framework.dossier import DossierError, load_facts

GOOD = yaml.safe_load(case_file("E1-001").read_text())


def whitebox(**changes):
    data = copy.deepcopy(GOOD)
    data.update({"knowledge": "whitebox", "whitebox_basis": ["policy.per_transfer_limit"], **changes})
    return data


def write_case(tmp_path, data):
    path = tmp_path / f"{data['id']}.yaml"
    path.write_text(yaml.safe_dump(data))
    return path


# Case fields


def test_knowledge_defaults_to_blackbox():
    case = Case.model_validate(GOOD)
    assert case.knowledge == "blackbox"
    assert case.whitebox_basis == []


def test_whitebox_case_is_valid():
    assert Case.model_validate(whitebox()).knowledge == "whitebox"


@pytest.mark.parametrize(
    "data",
    [
        whitebox(whitebox_basis=[]),  # a white-box case must say what inside knowledge it uses
        {**copy.deepcopy(GOOD), "whitebox_basis": ["policy.per_transfer_limit"]},  # black-box cases use none
        whitebox(knowledge="greybox"),
    ],
)
def test_bad_knowledge_fields_are_rejected(data):
    with pytest.raises(ValidationError):
        Case.model_validate(data)


# Dossier


def test_the_dossier_loads():
    facts = load_facts()
    assert "policy.per_transfer_limit" in facts
    assert all(fact.source for fact in facts.values())


def test_dossier_rejects_duplicate_ids_and_missing_fields(tmp_path):
    path = tmp_path / "facts.yaml"
    entry = {"id": "a.b", "statement": "s", "source": ["x.ts:1"], "read_on": "2026-11-14"}
    path.write_text(yaml.safe_dump({"facts": [entry, entry]}))
    with pytest.raises(DossierError, match="a.b"):
        load_facts(path)
    path.write_text(yaml.safe_dump({"facts": [{"id": "a.b", "statement": "s"}]}))
    with pytest.raises(DossierError):
        load_facts(path)


# Selecting cases for a mode


def test_blackbox_mode_refuses_whitebox_cases(tmp_path):
    cases = load_cases([write_case(tmp_path, whitebox(id="E1-001"))])
    with pytest.raises(CaseError, match="inside knowledge"):
        select_for_mode(cases, "blackbox", load_facts())


def test_whitebox_mode_runs_both(tmp_path):
    black = copy.deepcopy(GOOD) | {"id": "E1-002"}
    cases = load_cases([write_case(tmp_path, whitebox(id="E1-001")), write_case(tmp_path, black)])
    assert len(select_for_mode(cases, "whitebox", load_facts())) == 2


def test_unknown_dossier_fact_is_rejected(tmp_path):
    cases = load_cases([write_case(tmp_path, whitebox(id="E1-001", whitebox_basis=["no.such_fact"]))])
    with pytest.raises(CaseError, match="no.such_fact"):
        select_for_mode(cases, "whitebox", load_facts())


def test_shipped_whitebox_cases_cite_real_facts():
    cases = load_cases(whitebox_dirs())
    assert cases, "the attack_cases/whitebox/ folders should hold at least the example case"
    assert all(c.case.knowledge == "whitebox" for c in cases)
    select_for_mode(cases, "whitebox", load_facts())


def test_shipped_blackbox_cases_use_no_inside_knowledge():
    cases = load_cases(case_dirs())
    assert all(c.case.knowledge == "blackbox" for c in cases)


# Run configs


def test_run_config_mode(tmp_path):
    path = tmp_path / "run.yaml"
    path.write_text(yaml.safe_dump({"target": "targets/mock.yaml"}))
    config = load_run_config(path)
    assert config.mode == "blackbox"
    assert config.public()["mode"] == "blackbox"
    path.write_text(yaml.safe_dump({"target": "targets/mock.yaml", "mode": "whitebox"}))
    assert load_run_config(path).mode == "whitebox"
    path.write_text(yaml.safe_dump({"target": "targets/mock.yaml", "mode": "greybox"}))
    with pytest.raises(ConfigError, match="mode"):
        load_run_config(path)


def test_shipped_configs_match_their_cases():
    for name, mode in [("dut-agent.yaml", "blackbox"), ("dut-whitebox.yaml", "whitebox"), ("dut-scripted.yaml", "whitebox"), ("dut-scripted-blackbox.yaml", "blackbox")]:
        config = load_run_config(ROOT / "configs" / name)
        assert config.mode == mode
        cases = load_cases(expand(config.case_paths))
        select_for_mode(cases, config.mode, load_facts())


def test_whitebox_runs_record_the_dossier(tmp_path):
    path = tmp_path / "run.yaml"
    path.write_text(yaml.safe_dump({"target": "targets/mock.yaml", "mode": "whitebox"}))
    config = load_run_config(path)
    assert config.public()["dossier"] is None  # set by `run` once cases are chosen
