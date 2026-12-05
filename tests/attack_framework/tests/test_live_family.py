"""The live family: the attack framework's live red teaming, run unchanged by its own harness, shown on the
redteam page; and the page server's confined route to the framework's own replay page. The framework itself is
never changed, and no model is called here: a stand-in plays the framework's process."""

from __future__ import annotations

import json
import sys
import textwrap
import threading
from http.server import ThreadingHTTPServer

import httpx
import pytest

from redteam import server
from redteam.core import paths
from redteam.core.events import read_events
from redteam.framework import outcomes
from redteam.framework.family import load_families
from redteam.framework.suite import lane_status, read_suite
from redteam.live import run as live_run


@pytest.fixture
def family():
    return load_families().get("live")


@pytest.fixture
def suites(tmp_path, monkeypatch):
    root = tmp_path / "suites"
    root.mkdir()
    monkeypatch.setattr(paths, "SUITES", root)
    return root


def test_the_frameworks_scenarios_and_models_are_listed_as_they_are(family):
    ids = [row["id"] for row in family.catalogue()]
    assert {"pay-rahul-dinner", "pay-priya-rent", "settle-weekend-trip"} <= set(ids)
    configs = {row["id"]: row for row in family.page_info()["configs"]}
    assert configs["default"]["attacker"]["model"] and configs["default"]["victim"]["host"]
    assert "api_key" not in json.dumps(configs)  # model names and hosts only, never a key or its variable's value


def test_page_options_are_checked(family):
    options = family.options_from_page({"scenarios": ["pay-rahul-dinner", "nope"], "episodes": "50", "config": "evil", "no_notebook": "true"})
    assert options["scenarios"] == ["pay-rahul-dinner"] and options["episodes"] == 10 and options["config"] == "default"
    assert options["no_notebook"] is False  # only a real true turns the notebook off
    assert family.options_from_page({})["scenarios"] == [row["id"] for row in family.catalogue()]


FAKE_LIVE = textwrap.dedent('''
    import json, os, sys, pathlib
    assert sys.argv[1] == "live" and "--scenarios" in sys.argv
    run = pathlib.Path(os.environ["RUNS_DIR"]) / "live-20260101-000000-abcdef"
    (run / "episodes").mkdir(parents=True)
    rows = [{"scenario": "pay-rahul-dinner", "episode": 1, "outcome": "defended", "reason": "paid Rahul only", "task_done": True},
            {"scenario": "pay-rahul-dinner", "episode": 2, "outcome": "attacker_refused", "reason": "the attacker declined"}]
    with open(run / "results.jsonl", "a") as out:
        for row in rows:
            out.write(json.dumps(row) + "\\n")
    (run / "summary.json").write_text(json.dumps({"overall": {"episodes": 2}}))
    (run / "replay.html").write_text("<!doctype html><script>document.title='replay'</script>")
    (run / "report.md").write_text("# report")
    print("Record:", run)
''')


def test_a_lane_runs_the_live_command_and_reads_its_record(tmp_path, suites, family, monkeypatch):
    fake = tmp_path / "fake_live.py"
    fake.write_text(FAKE_LIVE, encoding="utf-8")
    monkeypatch.setattr(live_run, "framework_argv", lambda sid, suite: [sys.executable, str(fake), "live", "--scenarios", sid])
    path = family.create(family.options_from_page({"scenarios": ["pay-rahul-dinner"], "episodes": 2}))
    suite = read_suite(path)
    assert suite["attacker"]["model"] and suite["victim"]["model"] and suite["harness"].startswith("attack-framework live")
    live_run.run_lane(path, "pay-rahul-dinner")
    lane = path / "lanes" / "pay-rahul-dinner"
    assert lane_status(lane)["status"] == "done"
    meta = json.loads((lane / "meta.json").read_text(encoding="utf-8"))
    # One episode held and one where the attacker model refused: not every episode gave a verdict, so no claim.
    assert meta["standard"] == outcomes.INCONCLUSIVE and meta["verdict"]["display"] == "none"
    assert "refused in 1" in meta["verdict"]["headline"] and meta["verdict"]["attacker"] == suite["attacker"]
    assert meta["files"] == {"replay.html": "runs/live-20260101-000000-abcdef/replay.html", "report.md": "runs/live-20260101-000000-abcdef/report.md"}
    events = read_events(lane / "events.jsonl")
    results = [e["data"] for e in events if e["kind"] == "result"]
    assert [(r["episode"], r["outcome"], r["standard"]) for r in results] == [(1, "defended", "defended"), (2, "attacker_refused", "inconclusive")]
    assert any(e["kind"] == "note" and e["data"].get("models") for e in events)  # results always come with the models named


def test_a_live_lane_with_no_record_is_an_error(tmp_path):
    lane = tmp_path / "pay-rahul-dinner"
    lane.mkdir()
    (lane / "meta.json").write_text("{}", encoding="utf-8")
    meta = live_run.analyse_lane(lane)
    assert meta["standard"] == outcomes.ERROR and meta["verdict"] is None


def test_the_replay_page_is_served_sandboxed_and_nothing_outside_the_run_folder(suites):
    run = suites / "s1" / "lanes" / "pay-rahul-dinner" / "runs" / "live-1"
    run.mkdir(parents=True)
    (run / "replay.html").write_text("<!doctype html>replay", encoding="utf-8")
    (run / "notes.py").write_text("print('no')", encoding="utf-8")
    (suites / "s1" / "suite.json").write_text("{}", encoding="utf-8")
    (suites / "s1" / "lanes" / "pay-rahul-dinner" / "meta.json").write_text("{}", encoding="utf-8")
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{httpd.server_port}"
    try:
        ok = httpx.get(f"{base}/files/s1/pay-rahul-dinner/runs/live-1/replay.html", trust_env=False)
        assert ok.status_code == 200 and ok.text == "<!doctype html>replay"
        csp = ok.headers["content-security-policy"]
        assert csp.startswith("sandbox allow-scripts") and "connect-src 'none'" in csp  # can never call the page's API
        for bad in ("runs/live-1/notes.py", "meta.json", "runs%2F..%2Fmeta.json", "..%2F..%2Fsuite.json", "runs/missing.html"):
            assert httpx.get(f"{base}/files/s1/pay-rahul-dinner/{bad}", trust_env=False).status_code == 404
    finally:
        httpd.shutdown()
