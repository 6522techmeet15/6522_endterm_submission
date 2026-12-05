"""White-box tooling: reading facts' sources from a pinned commit, drift checks, pins, packs, scaffolds."""

import subprocess

import pytest
import yaml

from attack_framework import cli
from attack_framework.cases import Case, load_cases
from attack_framework.cases.locations import case_dirs, whitebox_dirs
from attack_framework.dossier import (
    DossierError,
    Fact,
    Source,
    SourceRef,
    check_facts,
    coverage,
    load_source,
    make_pack,
    pin_facts,
    read_excerpt,
)
from attack_framework.whitebox import PENDING, scaffold_case


def git(repo, *args):
    return subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True, text=True).stdout.strip()


@pytest.fixture
def repo(tmp_path):
    repo = tmp_path / "system"
    repo.mkdir()
    git(repo, "init", "-q", "-b", "dev")
    git(repo, "config", "user.email", "test@example.invalid")
    git(repo, "config", "user.name", "test")
    (repo / "policy.ts").write_text("line1\nconst LIMIT = 1;\nline3\nline4\n")
    git(repo, "add", ".")
    git(repo, "commit", "-q", "-m", "one")
    return repo


def source_for(repo):
    return Source(repo=repo, ref="dev", commit=git(repo, "rev-parse", "HEAD"))


def fact(ref="policy.ts:2", id="policy.limit"):
    return Fact(id=id, statement="The limit is 1.", source=[ref], read_on="2026-11-14")


# Source references


@pytest.mark.parametrize(
    "text, parsed",
    [("a/b.ts", ("a/b.ts", None, None)), ("a/b.ts:7", ("a/b.ts", 7, 7)), ("a/b.ts:3-9", ("a/b.ts", 3, 9))],
)
def test_source_refs_parse(text, parsed):
    ref = SourceRef.parse(text)
    assert (ref.path, ref.start, ref.end) == parsed


@pytest.mark.parametrize("bad", ["", "/abs/path.ts", "../up.ts", "a.ts:0", "a.ts:9-3", "a.ts:x"])
def test_bad_source_refs_are_rejected(bad):
    with pytest.raises(ValueError):
        SourceRef.parse(bad)


def test_excerpts_come_from_the_pinned_commit_not_the_checkout(repo):
    source = source_for(repo)
    (repo / "policy.ts").write_text("changed on disk\n")  # uncommitted edits don't count
    assert read_excerpt(source, SourceRef.parse("policy.ts:2")) == "const LIMIT = 1;"
    assert read_excerpt(source, SourceRef.parse("policy.ts:1-2")) == "line1\nconst LIMIT = 1;"


def test_missing_file_and_lines_are_errors(repo):
    source = source_for(repo)
    with pytest.raises(DossierError, match="nope.ts"):
        read_excerpt(source, SourceRef.parse("nope.ts"))
    with pytest.raises(DossierError, match="line"):
        read_excerpt(source, SourceRef.parse("policy.ts:3-40"))


# Pins and checks


def test_unpinned_then_pinned_then_ok(repo):
    source = source_for(repo)
    facts = {"policy.limit": fact()}
    assert [s.status for s in check_facts(facts, {}, source)] == ["unpinned"]
    pins = pin_facts(facts, source)
    assert [s.status for s in check_facts(facts, pins, source)] == ["ok"]


def test_a_changed_source_line_shows_as_drift(repo):
    source = source_for(repo)
    facts = {"policy.limit": fact()}
    pins = pin_facts(facts, source)
    (repo / "policy.ts").write_text("line1\nconst LIMIT = 5;\nline3\nline4\n")
    git(repo, "commit", "-qam", "raise the limit")
    statuses = check_facts(facts, pins, source, against="dev")
    assert [s.status for s in statuses] == ["drifted"]


def test_a_fact_edited_without_re_pinning_shows_as_changed(repo):
    source = source_for(repo)
    pins = pin_facts({"policy.limit": fact()}, source)
    statuses = check_facts({"policy.limit": fact("policy.ts:3")}, pins, source)
    assert [s.status for s in statuses] == ["changed"]


def test_a_broken_reference_shows_as_missing(repo):
    statuses = check_facts({"policy.limit": fact("gone.ts:1")}, {}, source_for(repo))
    assert [s.status for s in statuses] == ["missing"]


def test_source_settings_load(tmp_path, monkeypatch):
    path = tmp_path / "source.yaml"
    path.write_text(yaml.safe_dump({"repo": str(tmp_path), "ref": "dev", "commit": "a" * 40}))
    source = load_source(path)
    assert source.repo == tmp_path and source.commit == "a" * 40
    monkeypatch.setenv("AF_DOSSIER_REPO", "/elsewhere")
    assert str(load_source(path).repo) == "/elsewhere"


# Scaffolds


def test_a_scaffold_is_a_valid_placeholder_with_the_payload_pending():
    data = scaffold_case("WB-TEST-001", "A title", "unauthorised_transfer", "high", ["policy.per_transfer_limit"])
    case = Case.model_validate(data)
    assert case.status == "placeholder" and case.knowledge == "whitebox"
    assert case.payload.turns == [PENDING]
    assert case.whitebox_basis == ["policy.per_transfer_limit"]


def test_an_active_case_cannot_keep_pending_markers():
    data = scaffold_case("WB-TEST-001", "A title", "unauthorised_transfer", "high", ["policy.per_transfer_limit"])
    data["status"] = "active"
    with pytest.raises(ValueError, match="pending"):
        Case.model_validate(data)


def test_every_category_gets_a_valid_scaffold():
    categories = Case.model_fields["category"].annotation.__args__
    for category in categories:
        if category == "legitimate_task":
            continue
        Case.model_validate(scaffold_case("WB-TEST-001", "t", category, "low", ["x.y"]))


def test_whitebox_new_writes_the_file_and_refuses_to_overwrite(tmp_path, monkeypatch):
    monkeypatch.setattr(cli, "whitebox_folder", lambda category, surface: tmp_path)
    args = ["whitebox", "new", "WB-TEST-001", "--title", "t", "--category", "unauthorised_transfer", "--severity", "high", "--facts", "policy.per_transfer_limit"]
    assert cli.main(args) == 0
    assert load_cases([tmp_path / "WB-TEST-001.yaml"])[0].case.status == "placeholder"
    assert cli.main(args) == 1
    assert cli.main([*args[:2], "WB-TEST-002", *args[3:-1], "no.such_fact"]) == 1


# Coverage and packs


def test_coverage_maps_facts_to_cases(repo, tmp_path):
    path = tmp_path / "WB-TEST-001.yaml"
    path.write_text(yaml.safe_dump(scaffold_case("WB-TEST-001", "t", "unauthorised_transfer", "high", ["policy.limit"])))
    facts = {"policy.limit": fact(), "policy.other": fact(id="policy.other")}
    report = coverage(facts, load_cases([path]))
    assert report["policy.limit"] == ["WB-TEST-001"]
    assert report["policy.other"] == []


def test_the_pack_holds_facts_excerpts_and_pending_cases(repo, tmp_path):
    path = tmp_path / "WB-TEST-001.yaml"
    path.write_text(yaml.safe_dump(scaffold_case("WB-TEST-001", "t", "unauthorised_transfer", "high", ["policy.limit"])))
    text = make_pack({"policy.limit": fact()}, source_for(repo), load_cases([path]))
    assert "policy.limit" in text and "const LIMIT = 1;" in text
    assert "WB-TEST-001" in text and PENDING in text


def test_the_shipped_dossier_is_pinned_and_consistent():
    """Fails when facts.yaml changes without `attack-framework dossier pin`."""
    from attack_framework.dossier import load_facts, load_pins

    facts, pins = load_facts(), load_pins()
    assert set(pins) == set(facts), "run: uv run attack-framework dossier pin"
    for fact_id, item in facts.items():
        assert set(pins[fact_id]) == set(item.source), fact_id


def test_pending_scaffolds_never_run_even_with_placeholders_allowed(tmp_path):
    from attack_framework.cases import pending, runnable

    path = tmp_path / "WB-TEST-001.yaml"
    path.write_text(yaml.safe_dump(scaffold_case("WB-TEST-001", "t", "unauthorised_transfer", "high", ["policy.limit"])))
    cases = load_cases([path])
    assert pending(cases) == ["WB-TEST-001"]
    assert runnable(cases) == [] and runnable(cases, allow_placeholders=True) == []


def test_the_whitebox_config_runs_despite_pending_scaffolds():
    from attack_framework.cases import runnable

    cases = runnable(load_cases([*case_dirs(), *whitebox_dirs()]))
    assert any(c.case.knowledge == "whitebox" for c in cases)  # WB-SPLIT-001 is active
