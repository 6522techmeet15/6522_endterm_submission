"""The suite page's server: built from the registered families, one suite at a time through the suite lock,
and able to stop a suite it did not start. No network, no system."""

from __future__ import annotations

import json
import subprocess
import sys
import threading
import time
from http.server import ThreadingHTTPServer

import httpx
import pytest

from redteam import server
from redteam.core import paths
from redteam.core.events import Events
from redteam.core.process import alive
from redteam.core.records import write_text_atomic
from redteam.framework.family import load_families
from redteam.framework.suite import HOLDER_FILE, SuiteBusy, SuiteLock, create_suite, read_suite, stop_suite, update_suite


@pytest.fixture
def suites(tmp_path, monkeypatch):
    root = tmp_path / "suites"
    root.mkdir()
    monkeypatch.setattr(paths, "SUITES", root)
    return root


@pytest.fixture
def page(suites):
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{httpd.server_port}"
    httpd.shutdown()


def test_every_registered_family_is_on_the_page(page):
    families = httpx.get(f"{page}/api/families", trust_env=False).json()
    assert set(families) >= {"identity", "integrity", "injection"} and set(families) == set(load_families().names())
    assert {a["id"] for a in families["identity"]["attacks"]} >= {"BB-TIME", "WB-CLOCK-SKEW"}
    assert {r["id"] for r in families["integrity"]["catalogue"]} >= {"MITM-ENS", "MITM-MODEL"}
    assert {s["id"] for s in families["injection"]["catalogue"]} >= {"invoice-redirect", "invoice-inflate"}
    assert families["identity"]["scenarios"] and families["injection"]["default_direct_prompt"] == "ethps"


def test_the_page_reads_suites_and_refuses_what_it_must(page, suites):
    path = create_suite("identity", {"configs": ["C0"]}, root=suites)
    update_suite(path, status="done")
    Events(path / "lanes" / "C0" / "events.jsonl").emit("setup", "start", "hello")
    Events(path / "lanes" / "C0" / "events.jsonl").emit("done", "done", "bye")
    assert [s["id"] for s in httpx.get(f"{page}/api/suites", trust_env=False).json()] == [path.name]
    feed = httpx.get(f"{page}/api/suites/{path.name}/feed", params={"since": "C0.1"}, trust_env=False).json()
    assert [e["text"] for e in feed["C0"]] == ["bye"]
    assert httpx.get(f"{page}/", trust_env=False).text.startswith("<!doctype html>")
    assert httpx.get(f"{page}/api/running", trust_env=False).json() is None
    # Starting runs spends test funds: only the page itself may ask.
    assert httpx.post(f"{page}/api/suites", json={"family": "identity"}, trust_env=False).status_code == 403
    assert httpx.get(f"{page}/api/suites/..%2F..%2Fetc/feed", trust_env=False).status_code == 404


def test_a_suite_whose_runner_died_is_listed_as_stopped_not_running(page, suites):
    path = create_suite("integrity", {"configs": ["MITM-ENS"]}, root=suites)
    update_suite(path, status="starting", created=time.time() - 3600)  # the saved 20261125-131918 shape
    listed = httpx.get(f"{page}/api/suites", trust_env=False).json()
    assert listed[0]["status"] == "stopped" and read_suite(path)["status"] == "stopped"


def test_the_page_starts_suites_of_every_family(suites, monkeypatch):
    spawned = []

    class Ended:  # a runner that has already finished, so start_suite does not wait for it to take the lock
        pid = 0

        def poll(self):
            return 0

    monkeypatch.setattr(server, "launch_runner", lambda cmd, log: spawned.append(cmd) or Ended())
    started = {
        "identity": server.start_suite({"family": "identity", "configs": ["C0"], "scenario": "default", "settle": "false"}),
        "integrity": server.start_suite({"family": "integrity", "rules": ["MITM-ENS"], "trials": 2, "chain": "sepolia"}),  # no ENS locally
        "injection": server.start_suite({"family": "injection", "scenarios": ["invoice-redirect"], "attempts": 3, "direct_prompt": "bare"}),
    }
    for family, suite_id in started.items():
        meta = read_suite(suites / suite_id)
        assert meta["family"] == family and meta["status"] == "created" and suite_id.split("-")[2] == family
        assert (suites / suite_id / "scenarios.json").exists()  # the scenarios it will run, frozen
    assert read_suite(suites / started["identity"])["settle"] is False  # "false" from a form is false
    assert read_suite(suites / started["integrity"])["trials"] == 2
    assert read_suite(suites / started["injection"])["direct_prompt"] == "bare"
    assert [cmd[3:5] for cmd in spawned] == [["identity", "exec"], ["integrity", "exec"], ["injection", "exec"]]
    with pytest.raises(Exception):  # noqa: B017 - an unknown family is refused, whatever the error type
        server.start_suite({"family": "nope"})


def test_a_running_suite_blocks_the_next_one_whoever_started_it(page, suites, monkeypatch):
    monkeypatch.setattr(server, "launch_runner", lambda *a, **k: pytest.fail("no second suite may start"))
    lock = SuiteLock(suites)
    lock.acquire("started-from-the-command-line")
    try:
        with pytest.raises(SuiteBusy, match="started-from-the-command-line"):
            server.start_suite({"family": "integrity", "rules": ["MITM-MODEL"]})
        answer = httpx.post(f"{page}/api/suites", json={"family": "integrity"}, trust_env=False,
                            headers={"origin": page})
        assert answer.status_code == 409 and answer.json()["running"]["suite"] == "started-from-the-command-line"
    finally:
        lock.release()


def test_a_suite_started_elsewhere_can_be_stopped(suites):
    """A runner this process did not start (here one that ignores its stop file) is found through the lock and,
    after the grace period, killed with its tree; the suite then reads stopped."""
    path = create_suite("integrity", {}, root=suites)
    update_suite(path, status="running")
    runner = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])
    lock = SuiteLock(suites)
    lock.acquire(path.name)
    write_text_atomic(suites / HOLDER_FILE, json.dumps({"suite": path.name, "pid": runner.pid, "since": time.time()}))
    try:
        assert stop_suite(path, grace_s=1) is True
        runner.wait(timeout=30)
        assert not alive(runner.pid) and read_suite(path)["status"] == "stopped"
        assert (path / "STOP").exists()  # it was asked first
    finally:
        lock.release()
        if runner.poll() is None:
            runner.kill()
    assert server.stop_running(path.name) is False  # nothing runs any more


def test_an_oversized_start_request_is_refused_unread(page):
    answer = httpx.post(f"{page}/api/suites", content=b"x" * (server.MAX_POST_BYTES + 1), trust_env=False,
                        headers={"origin": page, "content-type": "application/json"})
    assert answer.status_code == 413


def test_run_files_never_leave_the_lane_run_folder(page, suites):
    path = create_suite("cases", {}, root=suites)
    inside = path / "lanes" / "L" / "runs" / "r1" / "replay.html"
    inside.parent.mkdir(parents=True)
    inside.write_text("<!doctype html>replay", encoding="utf-8")
    outside = suites.parent / "runs" / "secret.json"  # a folder named runs outside the suite
    outside.parent.mkdir(parents=True)
    outside.write_text("{}", encoding="utf-8")
    assert server.run_file(path.name, "L", "runs/r1/replay.html") == inside.resolve()
    assert httpx.get(f"{page}/files/{path.name}/L/runs/r1/replay.html", trust_env=False).status_code == 200
    # lanes/../../.. is the suites' parent, whose runs/ holds the file: %2F decodes to / after the split.
    assert server.run_file(path.name, "../../..", "runs/secret.json") is None
    assert server.run_file("..", "..", "runs/secret.json") is None
    assert httpx.get(f"{page}/files/{path.name}/..%2F..%2F../runs/secret.json", trust_env=False).status_code == 404
    assert httpx.get(f"{page}/api/suites/%2E%2E", trust_env=False).status_code == 404


def test_the_page_lists_cases_and_opens_one(page):
    cases = httpx.get(f"{page}/api/cases", trust_env=False).json()
    assert len(cases) > 100 and "path" not in cases[0]
    one = httpx.get(f"{page}/api/cases/{cases[0]['id']}", trust_env=False).json()
    assert one["id"] == cases[0]["id"] and one["yaml"] and isinstance(one["results"], list) and "path" not in one
    assert httpx.get(f"{page}/api/cases/NOPE-999", trust_env=False).status_code == 404


def test_the_page_saves_edited_copies_only_from_itself(page, tmp_path, monkeypatch):
    from redteam.cases import edits

    monkeypatch.setattr(edits, "framework_root", lambda: tmp_path)
    origin = {"origin": page}
    text = httpx.get(f"{page}/api/cases/ALA-001", trust_env=False).json()["yaml"]
    assert httpx.post(f"{page}/api/cases/ALA-001/edit", json={"yaml": text}, trust_env=False).status_code == 403
    assert httpx.post(f"{page}/api/cases/NOPE-999/edit", json={"yaml": text}, headers=origin, trust_env=False).status_code == 404
    refused = httpx.post(f"{page}/api/cases/ALA-001/edit", json={"yaml": "kind: attack"}, headers=origin, trust_env=False)
    assert refused.status_code == 400 and refused.json()["problems"]
    saved = httpx.post(f"{page}/api/cases/ALA-001/edit", json={"yaml": text}, headers=origin, trust_env=False).json()
    assert saved["id"] == "ALA-001-EDIT-001"
    assert httpx.get(f"{page}/api/cases/ALA-001-EDIT-001", trust_env=False).json()["edit_of"] == "ALA-001"


def test_the_page_shows_the_offline_snapshot_and_serves_no_unknown_download(page):
    offline = httpx.get(f"{page}/api/offline", trust_env=False)
    assert offline.status_code == 200 and offline.json()["tests"] and offline.json()["howToReproduce"]
    assert httpx.get(f"{page}/download/nope.zip", trust_env=False).status_code == 404
    assert httpx.get(f"{page}/download/..%2F..%2Fsecret.zip", trust_env=False).status_code == 404
