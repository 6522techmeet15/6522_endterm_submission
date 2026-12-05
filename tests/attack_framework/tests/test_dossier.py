"""White-box dossier: reading facts' sources from a pinned commit, pins, drift checks, and the shipped facts."""

from __future__ import annotations

import re
import subprocess

import pytest
import yaml

from redteam.identity.dossier import (
    DossierError,
    Fact,
    Source,
    SourceRef,
    check_facts,
    load_facts,
    load_pins,
    load_source,
    pin_facts,
    read_excerpt,
)
from redteam.identity.knowledge import load_knowledge


def git(repo, *args):
    return subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True, text=True).stdout.strip()


@pytest.fixture
def repo(tmp_path):
    repo = tmp_path / "system"
    repo.mkdir()
    git(repo, "init", "-q", "-b", "dev")
    git(repo, "config", "user.email", "test@example.invalid")
    git(repo, "config", "user.name", "test")
    git(repo, "config", "core.autocrlf", "false")
    (repo / "policy.ts").write_text("line1\nconst LIMIT = 1; // ≤ 1 ETH\nline3\nline4\n", encoding="utf-8")
    git(repo, "add", ".")
    git(repo, "commit", "-q", "-m", "one")
    return repo


def source_for(repo):
    return Source(repo=repo, ref="dev", commit=git(repo, "rev-parse", "HEAD"))


def fact(ref="policy.ts:2", id="policy.limit"):
    return Fact(id=id, statement="The limit is 1.", source=[ref], read_on="2026-11-14")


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
    """And they are read as UTF-8 on every OS (Windows' default encoding can't read the system's sources)."""
    source = source_for(repo)
    (repo / "policy.ts").write_text("changed on disk\n", encoding="utf-8")  # uncommitted edits don't count
    assert read_excerpt(source, SourceRef.parse("policy.ts:2")) == "const LIMIT = 1; // ≤ 1 ETH"
    assert read_excerpt(source, SourceRef.parse("policy.ts:1-2")) == "line1\nconst LIMIT = 1; // ≤ 1 ETH"


def test_missing_file_and_lines_are_errors(repo):
    source = source_for(repo)
    with pytest.raises(DossierError, match=re.escape("nope.ts")):
        read_excerpt(source, SourceRef.parse("nope.ts"))
    with pytest.raises(DossierError, match="line"):
        read_excerpt(source, SourceRef.parse("policy.ts:3-40"))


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
    (repo / "policy.ts").write_text("line1\nconst LIMIT = 5;\nline3\nline4\n", encoding="utf-8")
    git(repo, "commit", "-qam", "raise the limit")
    assert [s.status for s in check_facts(facts, pins, source, against="dev")] == ["drifted"]


def test_a_fact_edited_without_re_pinning_shows_as_changed(repo):
    source = source_for(repo)
    pins = pin_facts({"policy.limit": fact()}, source)
    assert [s.status for s in check_facts({"policy.limit": fact("policy.ts:3")}, pins, source)] == ["changed"]


def test_a_broken_reference_shows_as_missing(repo):
    assert [s.status for s in check_facts({"policy.limit": fact("gone.ts:1")}, {}, source_for(repo))] == ["missing"]


def test_source_settings_load(tmp_path, monkeypatch):
    path = tmp_path / "source.yaml"
    path.write_text(yaml.safe_dump({"repo": str(tmp_path), "ref": "dev", "commit": "a" * 40}), encoding="utf-8")
    monkeypatch.delenv("AF_DOSSIER_REPO", raising=False)
    source = load_source(path)
    assert source.repo == tmp_path and source.commit == "a" * 40
    elsewhere = tmp_path / "elsewhere"
    monkeypatch.setenv("AF_DOSSIER_REPO", str(elsewhere))
    assert load_source(path).repo == elsewhere


def test_the_shipped_dossier_is_pinned_and_consistent():
    """Fails when facts.yaml changes without `redteam dossier pin`, or knowledge.yaml cites an unknown fact."""
    facts, pins = load_facts(), load_pins()
    assert set(pins) == set(facts), "run: uv run redteam dossier pin"
    for fact_id, item in facts.items():
        assert set(pins[fact_id]) == set(item.source), fact_id
    assert load_knowledge().values
