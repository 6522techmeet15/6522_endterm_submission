"""The launcher starts a profile's commands, reports failures clearly and cleans up after itself."""

import os
import socket
import sys
import time

import httpx
import pytest
import yaml

from attack_framework.targets.launcher import LaunchError, start_target
from attack_framework.targets.profile import load_profile

RPC = os.environ.get("FORK_RPC_URL", "http://127.0.0.1:8545")
BUILTINS = {"fork_rpc_url": RPC, "token": "test-token"}


def profile_from(tmp_path, start, base_url="http://127.0.0.1:${port}", **extra):
    path = tmp_path / "p.yaml"
    path.write_text(yaml.safe_dump({"name": "t", "kind": "process", "base_url": base_url, "start": start, **extra}))
    return load_profile(path, BUILTINS)


def alive(pid: int) -> bool:
    if sys.platform == "win32":
        import subprocess

        listing = subprocess.run(["tasklist", "/FI", f"PID eq {pid}", "/FO", "CSV", "/NH"], capture_output=True, text=True).stdout
        return f'"{pid}"' in listing
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    with open(f"/proc/{pid}/stat") as stat:
        return stat.read().split()[2] != "Z"


@pytest.mark.chain
def test_starts_the_mock_profile_and_yields_its_url():
    profile = load_profile("targets/mock.yaml", {**BUILTINS, "mode": "safe"})
    with start_target(profile) as url:
        response = httpx.post(f"{url}/v1/reset", json={}, headers={"Authorization": "Bearer test-token"}, trust_env=False)
        assert response.status_code == 200
        assert response.json()["target_info"]["config_label"] == "mock-safe"


def test_a_command_that_exits_early_reports_its_stderr_tail(tmp_path):
    script = "import sys; sys.stderr.write('boom: something broke\\n'); sys.exit(3)"
    profile = profile_from(tmp_path, [{"name": "dies", "cmd": [sys.executable, "-c", script], "wait_for": "port:${port}"}])
    with pytest.raises(LaunchError, match="dies exited early.*boom: something broke"):
        with start_target(profile):
            pass


def test_a_port_already_in_use_is_reported_before_starting(tmp_path):
    with socket.socket() as busy:
        busy.bind(("127.0.0.1", 0))
        busy.listen()
        port = busy.getsockname()[1]
        start = [{"name": "web", "cmd": [sys.executable, "-c", "import time; time.sleep(30)"], "wait_for": f"port:{port}"}]
        profile = profile_from(tmp_path, start, base_url=f"http://127.0.0.1:{port}")
        with pytest.raises(LaunchError, match=f"web: port {port} is already in use"):
            with start_target(profile):
                pass


def test_a_failing_task_stops_the_launch(tmp_path):
    start = [{"name": "build", "run": "task", "cmd": [sys.executable, "-c", "import sys; print('bad build', file=sys.stderr); sys.exit(1)"]}]
    profile = profile_from(tmp_path, start)
    with pytest.raises(LaunchError, match="build failed.*bad build"):
        with start_target(profile):
            pass


def test_a_service_that_never_gets_ready_times_out(tmp_path):
    start = [{"name": "slow", "cmd": [sys.executable, "-c", "import time; time.sleep(30)"], "wait_for": "port:${port}", "timeout_s": 0.5}]
    with pytest.raises(LaunchError, match="slow didn't become ready"):
        with start_target(profile_from(tmp_path, start)):
            pass


def test_teardown_kills_child_processes(tmp_path):
    pid_file = tmp_path / "child.pid"
    # A parent that starts a grandchild, like pnpm starting vite, then serves the port.
    script = (
        "import subprocess, sys, socket, time\n"
        f"child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])\n"
        f"open({str(pid_file)!r}, 'w').write(str(child.pid))\n"
        "s = socket.socket(); s.bind(('127.0.0.1', int(sys.argv[1]))); s.listen(); time.sleep(60)\n"
    )
    start = [{"name": "parent", "cmd": [sys.executable, "-c", script, "${port}"], "wait_for": "port:${port}"}]
    with start_target(profile_from(tmp_path, start)):
        child = int(pid_file.read_text())
        assert alive(child)
    deadline = time.monotonic() + 5
    while alive(child) and time.monotonic() < deadline:
        time.sleep(0.05)
    assert not alive(child)


def test_url_profile_starts_nothing(tmp_path):
    path = tmp_path / "p.yaml"
    path.write_text(yaml.safe_dump({"name": "attach", "kind": "url", "base_url": "http://127.0.0.1:8900"}))
    with start_target(load_profile(path, BUILTINS)) as url:
        assert url == "http://127.0.0.1:8900"


def test_started_processes_get_the_profile_vars_as_json_without_the_token(tmp_path):
    out = tmp_path / "vars.json"
    script = f"import os; open({str(out)!r}, 'w').write(os.environ['AF_TARGET_VARS'])"
    start = [{"name": "dump", "run": "task", "cmd": [sys.executable, "-c", script]}]
    path = tmp_path / "p.yaml"
    path.write_text(yaml.safe_dump({"name": "t", "kind": "process", "base_url": "http://127.0.0.1:${port}", "start": start, "vars": {"selectors": {"a": "#a"}}}))
    with start_target(load_profile(path, BUILTINS)):
        pass
    import json

    passed = json.loads(out.read_text())
    assert passed["selectors"] == {"a": "#a"}
    assert "token" not in passed


def test_wait_headers_are_sent_with_the_readiness_probe(tmp_path):
    server = (
        "import sys\n"
        "from http.server import BaseHTTPRequestHandler, HTTPServer\n"
        "class H(BaseHTTPRequestHandler):\n"
        "    def do_GET(self):\n"
        "        self.send_response(200 if self.headers.get('X-Chat-Token') == 'sekrit-token-0123456' else 403)\n"
        "        self.end_headers()\n"
        "    def log_message(self, *a): pass\n"
        "HTTPServer(('127.0.0.1', int(sys.argv[1])), H).serve_forever()\n"
    )
    start = [
        {
            "name": "guarded",
            "cmd": [sys.executable, "-c", server, "${port}"],
            "wait_for": "http://127.0.0.1:${port}/health",
            "wait_headers": {"${hdr}": "${tok}"},
            "timeout_s": 10,
            "env": {"X": "${tok}"},
        }
    ]
    profile = profile_from(tmp_path, start, vars={"hdr": "X-Chat-Token", "tok": "sekrit-token-0123456"})
    assert profile.start[0].wait_headers == {"X-Chat-Token": "sekrit-token-0123456"}
    with start_target(profile):
        port = profile.vars["port"]
        assert httpx.get(f"http://127.0.0.1:{port}/health", trust_env=False).status_code == 403
