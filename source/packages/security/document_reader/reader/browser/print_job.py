"""Print job (#305): one JSON job on stdin -> one JSON line on stdout. Opens a typed page in the installed
browser, headless, and prints it to a PDF; the host then checks that PDF like an upload.

``{"kind": "print", "url": ..., "browser": <path>}``, plus ``proxy``, ``allow_direct`` and ``scam_sites``
exactly as a fetch job (reader/worker.py). It runs as its own process with a minimal environment, like the
fetch worker. It decides nothing and never parses the page.

How the browser is kept apart from this computer, without a container:

- its own sandbox stays on (never ``--no-sandbox``);
- a new, empty profile in a temporary folder (no cookies, logins, extensions or wallet), with HOME and the
  temporary folders pointed there too, deleted afterwards;
- every connection goes through the guard proxy (reader/browser/guard_proxy.py), loopback included, and
  the browser looks up no names itself; QUIC is off and WebRTC may not go around the proxy;
- no pop-ups, permission prompts, notifications, sync, extensions or background services;
- ``JS_BROWSER_TIME_S`` in all, then its whole process group (Windows: process tree) is killed.

The answer is ``{"ok": true, "pdf_b64": ..., <guard counts>}`` or ``{"ok": false, "error": <code>, ...}``
with a fixed code (``timeout``, ``browser_error``, ``no_pdf``, ``too_large``, ``private_connection``,
``fetch_error``), never browser output or exception text. Always exits 0 with one line.
"""

from __future__ import annotations

import base64
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from typing import Any, Callable

from reader.browser.guard_proxy import GuardProxy
from reader.limits import JS_BROWSER_TIME_S, JS_RUN_BUDGET_MS, MAX_INPUT_BYTES
from reader.links.network_guard import BlockedTarget
from reader.worker import job_listed, job_proxy

PDF_NAME = "page.pdf"
_URL_CHARS = frozenset("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~:/?#[]@!$&'()*+,;=%")
#: Windows: what Edge and Chrome need from the environment to start at all.
_WINDOWS_ENV = ("SYSTEMROOT", "WINDIR", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA", "COMSPEC",
                "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE")


def safe_url(url: object) -> bool:
    """An http(s) URL of plain URL characters, which the browser can only read as the page to open."""
    return (isinstance(url, str) and 0 < len(url) <= 4096 and url.lower().startswith(("http://", "https://"))
            and all(c in _URL_CHARS for c in url))


def browser_argv(browser: str, proxy_port: int, profile_dir: str, pdf_path: str, url: str) -> list[str]:
    """The browser's command line. Every option keeps it on the guard proxy or off this computer's
    services; the page is after ``--``, so it can never be read as an option."""
    return [
        browser,
        "--headless=new",
        f"--user-data-dir={profile_dir}",
        "--no-first-run",
        "--no-default-browser-check",
        # the empty profile keeps no passwords: never ask the macOS Keychain or a Linux keyring (no prompt)
        "--use-mock-keychain",
        "--password-store=basic",
        "--disable-gpu",
        "--hide-scrollbars",
        "--mute-audio",
        # every connection to the guard proxy, loopback included, and no name looked up here
        f"--proxy-server=http://127.0.0.1:{proxy_port}",
        "--proxy-bypass-list=<-loopback>",
        "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
        "--disable-quic",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        # nothing of the browser's own: no extensions, sync, updates, reports or background requests
        "--disable-extensions",
        "--disable-component-extensions-with-background-pages",
        "--disable-default-apps",
        "--disable-background-networking",
        "--disable-sync",
        "--disable-component-update",
        "--disable-domain-reliability",
        "--disable-client-side-phishing-detection",
        "--disable-breakpad",
        "--no-pings",
        "--disable-features=Translate,OptimizationHints,MediaRouter,DialMediaRouteProvider,"
        "AutofillServerCommunication,CertificateTransparencyComponentUpdater,InterestFeedContentSuggestions",
        # the page asks for nothing and opens nothing else
        "--deny-permission-prompts",
        "--disable-notifications",
        "--block-new-web-contents",
        "--disable-dev-shm-usage",
        # let scripts run, then print
        f"--virtual-time-budget={JS_RUN_BUDGET_MS}",
        "--run-all-compositor-stages-before-draw",
        "--no-pdf-header-footer",
        f"--print-to-pdf={pdf_path}",
        "--",
        url,
    ]


def browser_env(home: str, parent: dict[str, str] | None = None) -> dict[str, str]:
    """The browser's environment: PATH (and what Windows needs to start a program), with the home and
    temporary folders all pointed at the run's own folder, so the browser keeps nothing of the user's."""
    parent = dict(os.environ) if parent is None else parent
    env = {"PATH": parent.get("PATH", os.defpath)}
    env.update({k: parent[k] for k in _WINDOWS_ENV if k in parent})
    for name in ("HOME", "TMPDIR", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
                 "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR"):
        env[name] = home
    return env


def _test_hooks(job: dict) -> dict[str, Any]:
    """Tests only (env ``READER_TEST_HOOKS=1``, else ignored): ``debug_hosts`` (name -> address) replaces
    the DNS lookup, so a local test server stands in for a public site and every other name and address is
    refused; ``debug_http_ports`` are the plain-http ports allowed instead of 80."""
    if os.environ.get("READER_TEST_HOOKS") != "1":
        return {}
    hooks: dict[str, Any] = {}
    table = job.get("debug_hosts")
    if isinstance(table, dict):
        hooks["resolve"] = _table_resolver(table)
    ports = job.get("debug_http_ports")
    if isinstance(ports, list) and all(isinstance(p, int) and not isinstance(p, bool) for p in ports):
        hooks["http_ports"] = frozenset(ports)
    return hooks


def _table_resolver(table: dict) -> Callable[..., list[str]]:
    """A lookup that knows only ``table``'s names: every other name, and every address, is refused."""

    def resolve(host: str, timeout: float = 0.0) -> list[str]:
        address = table.get(host)
        if not isinstance(address, str):
            # error-message-ok: test hook only; the guard proxy turns it into a refused connection
            raise BlockedTarget("not in the test table")
        return [address]

    return resolve


def _kill(proc: subprocess.Popen) -> None:
    """Stop the browser and every process it started."""
    if os.name == "nt":
        subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)], stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, check=False)
    else:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            pass
    try:
        proc.kill()
    except OSError:
        pass
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        pass


def run_print(job: dict) -> dict[str, Any]:
    """Open and print the job's page. Never raises."""
    url, browser = job.get("url"), job.get("browser")
    if job.get("kind") != "print" or not safe_url(url) or not isinstance(browser, str) or not os.path.isfile(browser):
        return {"ok": False, "error": "browser_error"}
    proxy = job_proxy(job)
    allow_direct = job.get("allow_direct") is True
    if job.get("proxy") and not proxy and not allow_direct:
        return {"ok": False, "error": "private_connection"}  # a proxy that cannot be used never means "directly"
    try:
        listed = job_listed(job)
    except Exception:  # noqa: BLE001 - the host has a scam list: never go ahead without it
        return {"ok": False, "error": "fetch_error"}
    deadline = time.monotonic() + JS_BROWSER_TIME_S
    folder = tempfile.mkdtemp(prefix="reader-browser-")
    guard = GuardProxy(deadline=deadline + 1.0, upstream=proxy, allow_direct=allow_direct, listed=listed,
                       **_test_hooks(job))
    out: dict[str, Any]
    try:
        port = guard.start()
        profile, pdf_path = os.path.join(folder, "profile"), os.path.join(folder, PDF_NAME)
        os.mkdir(profile)
        proc = subprocess.Popen(
            browser_argv(browser, port, profile, pdf_path, url), stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=browser_env(folder), cwd=folder,
            start_new_session=os.name != "nt",
        )
        try:
            proc.wait(timeout=max(1.0, deadline - time.monotonic()))
            timed_out = False
        except subprocess.TimeoutExpired:
            timed_out = True
        finally:
            _kill(proc)
        size = os.path.getsize(pdf_path) if os.path.isfile(pdf_path) else 0
        if timed_out:
            out = {"ok": False, "error": "timeout"}
        elif size == 0:
            out = {"ok": False, "error": "no_pdf"}
        elif size > MAX_INPUT_BYTES:
            out = {"ok": False, "error": "too_large"}
        else:
            with open(pdf_path, "rb") as fh:
                out = {"ok": True, "pdf_b64": base64.b64encode(fh.read(MAX_INPUT_BYTES + 1)).decode("ascii")}
    except Exception:  # noqa: BLE001 - never echo browser or exception text
        out = {"ok": False, "error": "browser_error"}
    finally:
        guard.stop()
        shutil.rmtree(folder, ignore_errors=True)
    stats = guard.stats.as_dict()
    if not out["ok"] and stats["proxy_down"] and not allow_direct:
        out = {"ok": False, "error": "private_connection"}
    return {**out, **stats}


def main() -> int:
    """Write exactly one JSON line to the real stdout, whatever happens."""
    real = sys.stdout
    sys.stdout = sys.stderr
    try:
        try:
            job = json.loads(sys.stdin.buffer.read().decode("utf-8"))
        except Exception:  # noqa: BLE001
            job = None
        line = run_print(job) if isinstance(job, dict) else {"ok": False, "error": "browser_error"}
    finally:
        sys.stdout = real
    real.buffer.write(json.dumps(line, ensure_ascii=True).encode("ascii") + b"\n")
    real.buffer.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
