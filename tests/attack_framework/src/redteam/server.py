"""The suite page: a local web server for watching and starting suites of every family.

  redteam ui [--port 8800]    then open http://127.0.0.1:8800

It serves the page in core/ui/ and a small JSON API over the suites folder. Everything family-specific comes
from the registered families (framework/family.py): the page lists what each can run, and starting a suite
spawns `redteam <family> exec <dir>`. The page only reads the files suites write, so a finished suite can be
opened and replayed later, by anyone with the run folder.

One suite runs at a time, whoever starts it (framework/suite.py's lock): a suite started from the command line
shows as running, and Stop stops it too. A suite whose runner is gone is marked stopped in its suite.json.

127.0.0.1 only. POSTs (start, stop) must come from the page itself (Origin check), because they spend test
funds and start processes.
"""

from __future__ import annotations

import json
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

from redteam.core import paths
from redteam.core.chain import load_chains
from redteam.core.events import read_events
from redteam.core.lanes import preflight
from redteam.core.matrix import load_matrix
from redteam.core.paths import UI_DIR
from redteam.core.process import spawn_options
from redteam.core.records import read_text_retry
from redteam.framework.family import instance, load_families
from redteam.framework.suite import LANE_STATUS, SuiteBusy, holder, settle_status, stop_suite

TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8"}
# What a lane's framework run folder may hold (the attack framework's own record: its replay page, episode videos,
# reports). Served as files, never run; anything else is refused.
RUN_FILE_TYPES = {".html": "text/html; charset=utf-8", ".webm": "video/webm", ".md": "text/plain; charset=utf-8",
                  ".json": "application/json", ".jsonl": "text/plain; charset=utf-8", ".txt": "text/plain; charset=utf-8"}
# The framework's replay page is one self-contained file with its own inline script and style, and it shows text
# the attacker model wrote. So it runs sandboxed in an opaque origin (any request it made to this server's API would
# carry Origin "null" and be refused), may fetch nothing, and may only load the videos beside it.
RUN_FILE_CSP = ("sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
                "img-src data:; connect-src 'none'; media-src http://127.0.0.1:{port} http://localhost:{port}")
# The suite page: its own files, plus the wallet page's two web fonts from Google Fonts (as the wallet page loads them).
PAGE_CSP = ("default-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; "
            "script-src 'self'; connect-src 'self'")
MAX_POST_BYTES = 100_000
LANE_SKIP = {"system_env", "data_dir"}  # lane meta.json fields the page never needs
_running: dict[str, subprocess.Popen] = {}
_stopping: set[str] = set()
_preflight_cache: dict[str, tuple[float, list]] = {}
# The page server is threaded: without this, two clicks on Start could both pass the "one suite at a time" check.
_start_lock = threading.Lock()


def suites_root() -> Path:
    return paths.SUITES


def _read_json(path: Path) -> dict:
    try:
        return json.loads(read_text_retry(path))
    except (OSError, ValueError):
        return {}


def families() -> dict[str, dict]:
    return {family.name: family.page_info() for family in load_families()}


def configs() -> list[dict]:
    return [{"name": c.name, "title": c.title, "protections": c.protections} for c in load_matrix().values()]


def chains() -> dict[str, dict]:
    """What the page needs to show a chain's raw answers in human units: token symbols and decimals by address,
    and the ETH/USD feed's decimals."""
    return {name: {"chain_id": c.chain_id, "eth_usd_decimals": int((c.eth_usd_feed or {}).get("decimals", 8)),
                   "tokens": {t.address: {"symbol": t.symbol, "decimals": t.decimals} for t in c.tokens.values()}}
            for name, c in load_chains().items()}


def suite_list() -> list[dict]:
    out = []
    for path in sorted(suites_root().glob("*/suite.json"), reverse=True):
        try:
            meta = settle_status(path.parent)
        except (OSError, ValueError):
            continue
        meta.setdefault("id", path.parent.name)
        meta.setdefault("family", "identity")  # suites from before suite.json named its family were all identity
        if meta["id"] in _stopping and meta.get("status") in ("created", "running"):
            meta["status"] = "stopping"
        out.append(meta)
    return out


def suite_detail(suite_id: str) -> dict:
    path = suites_root() / suite_id
    meta = settle_status(path)
    meta.setdefault("family", "identity")  # suites from before suite.json named its family were all identity
    lanes = {}
    for lane_dir in sorted((path / "lanes").glob("*")):
        info = _read_json(lane_dir / "lane.json")
        run = {k: v for k, v in _read_json(lane_dir / "meta.json").items() if k not in LANE_SKIP}
        lanes[lane_dir.name] = {**run, "wallet": info.get("wallet") or run.get("wallet"), "ports": info.get("ports"),
                                "funded_from_main": info.get("funded_from_main"), "lane_status": _read_json(lane_dir / LANE_STATUS)}
    meta["lane_records"] = meta.get("lanes") or {}
    meta["lanes"] = lanes
    if suite_id in _stopping and meta.get("status") in ("created", "running"):
        meta["status"] = "stopping"
    return meta


def feed(suite_id: str, since: dict[str, int]) -> dict[str, list[dict]]:
    path = suites_root() / suite_id
    out = {"_suite": read_events(path / "events.jsonl", since.get("_suite", 0))}
    for lane_dir in sorted((path / "lanes").glob("*")):
        out[lane_dir.name] = read_events(lane_dir / "events.jsonl", since.get(lane_dir.name, 0))
    return out


def folder_name(name: str) -> bool:
    """Is this one plain folder name (a suite id, a lane label)? Not empty, not . or .., and no separator or drive
    (`%2F` in a URL decodes to /, so a name must be checked after unquoting)."""
    return bool(name) and name not in (".", "..") and not any(c in name for c in "/\\:") and "\0" not in name


def run_file(suite_id: str, lane: str, rest: str) -> Path | None:
    """A file inside one lane's framework run folder, by its path from the lane folder (`runs/<run>/replay.html`, as
    the lane's meta.json names it), or None: never anything outside lanes/<lane>/runs/ of a suite in suites_root()."""
    if not (folder_name(suite_id) and folder_name(lane)):
        return None
    root = suites_root().resolve()
    lane_dir = root / suite_id / "lanes" / lane
    base = (lane_dir / "runs").resolve()
    if not base.is_relative_to(root):
        return None
    try:
        target = (lane_dir / rest).resolve()
    except (OSError, ValueError):
        return None
    if not target.is_relative_to(base) or not target.is_file() or target.suffix.lower() not in RUN_FILE_TYPES:
        return None
    return target


def start_suite(body: dict) -> str:
    if not isinstance(body, dict):
        raise ValueError("the start request must be a JSON object")
    with _start_lock:
        current = holder(suites_root())
        if current:
            raise SuiteBusy(current)
        family = instance(str(body.get("family") or ""))
        path = family.create(family.options_from_page(body))
        process = launch_runner([sys.executable, "-m", "redteam", family.name, "exec", str(path)], path / "suite.log")
        _running[path.name] = process
        # Hold the start lock until the runner holds the suite lock (or has already ended), so a second click can't
        # slip in between.
        deadline = time.time() + 30
        while time.time() < deadline and process.poll() is None and (holder(suites_root()) or {}).get("suite") != path.name:
            time.sleep(0.2)
        return path.name


def launch_runner(cmd: list[str], log_path: Path) -> subprocess.Popen:
    """Start a suite runner in its own process group, logging to suite.log. stdin=DEVNULL: a page server whose
    console is gone has no valid input handle to pass on, and Windows then refuses to start the run (seen
    2026-11-25: suites created but never run). Not contained in this server's job: closing the page leaves a
    running suite running."""
    with log_path.open("w", encoding="utf-8") as log:  # the runner keeps its own handle; holding one here would lock the file on Windows
        return subprocess.Popen(cmd, cwd=paths.ROOT, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, **spawn_options())


def stop_running(suite_id: str) -> bool:
    """Stop a suite in the background (it may take a minute: lanes stop their systems). False if none runs."""
    path = suites_root() / suite_id
    process = _running.get(suite_id)
    current = holder(suites_root())
    if (process is None or process.poll() is not None) and not (current and current.get("suite") == suite_id):
        return False
    _stopping.add(suite_id)

    def work() -> None:
        try:
            stop_suite(path, process)
        finally:
            _stopping.discard(suite_id)

    threading.Thread(target=work, name=f"stop-{suite_id}", daemon=True).start()
    return True


class Handler(BaseHTTPRequestHandler):
    server_version = "redteam-ui"

    def log_message(self, *_):
        pass

    def _json(self, status: int, data) -> None:
        body = json.dumps(data, default=str).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.send_header("cache-control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _host_ok(self) -> bool:
        host = (self.headers.get("host") or "").split(":")[0]
        return host in ("127.0.0.1", "localhost")

    def do_GET(self):  # noqa: N802
        if not self._host_ok():
            return self._json(403, {"error": "wrong host"})
        parts = urlsplit(self.path)
        path, query = parts.path, parse_qs(parts.query)
        try:
            if path in ("/", "/index.html"):
                return self._file(UI_DIR / "index.html")
            if path in ("/app.js", "/style.css"):
                return self._file(UI_DIR / path.lstrip("/"))
            if path.startswith("/files/"):
                # /files/<suite>/<lane>/<path inside the lane's framework run folder>
                parts = path.split("/", 4)
                found = run_file(unquote(parts[2]), unquote(parts[3]), unquote(parts[4])) if len(parts) == 5 and parts[2] and parts[3] else None
                if found is None:
                    return self._json(404, {"error": "no such file"})
                return self._file(found, RUN_FILE_TYPES[found.suffix.lower()], RUN_FILE_CSP.format(port=self.server.server_address[1]))
            if path == "/api/families":
                return self._json(200, families())
            if path == "/api/chains":
                return self._json(200, chains())
            if path == "/api/configs":
                return self._json(200, configs())
            if path == "/api/running":
                return self._json(200, holder(suites_root()))
            if path == "/api/preflight":
                # One family's checks, for the page's choices (family_checks); no family: identity's, the full matrix.
                fresh = query.get("fresh", ["0"])[0] == "1"
                pick = {k: (query.get(k) or [""])[0] or None for k in ("family", "chain", "model", "live")}
                key = "|".join(str(v) for v in pick.values())
                cached = _preflight_cache.get(key)
                if fresh or cached is None or time.time() - cached[0] > 60:
                    from redteam.core.lanes import family_checks

                    found = family_checks(pick["family"], pick["chain"], pick["model"], pick["live"]) if pick["family"] else preflight()
                    _preflight_cache[key] = (time.time(), [c.__dict__ for c in found])
                return self._json(200, _preflight_cache[key][1])
            if path == "/api/suites":
                return self._json(200, suite_list())
            if path.startswith("/download/") and path.endswith(".zip"):
                from redteam.cases.history import run_zip

                run_id = unquote(path[len("/download/"):-len(".zip")])
                found = run_zip(run_id) if folder_name(run_id) else None
                if found is None:
                    return self._json(404, {"error": "no such run"})
                return self._download(*found)
            if path.startswith("/api/evidence/"):
                from redteam.cases.history import trial_evidence

                parts = [unquote(p) for p in path.split("/")[3:]]
                found = (trial_evidence(parts[0], parts[1], int(parts[2]))
                         if len(parts) == 3 and folder_name(parts[0]) and parts[2].isdigit() else None)
                return self._json(200, found) if found else self._json(404, {"error": "no such evidence"})
            if path == "/api/offline":
                from redteam.cases.history import offline_results

                from redteam.evals.run import offline_rerun_results, offline_reruns

                run = query.get("run", [""])[0]
                found = (offline_rerun_results(run) if folder_name(run) else None) if run else offline_results()
                if not found:
                    return self._json(404, {"error": "no such results"})
                return self._json(200, {**found, "reruns": offline_reruns(), "showing": run or None})
            if path == "/api/cases":
                from redteam.cases.history import case_list

                return self._json(200, case_list())
            if path.startswith("/api/cases/"):
                from redteam.cases.history import case_detail

                found = case_detail(unquote(path.split("/", 3)[3]))
                return self._json(200, found) if found else self._json(404, {"error": "no such case"})
            if path.startswith("/api/suites/"):
                rest = path.split("/")[3:]
                suite_id = rest[0]
                if not folder_name(unquote(suite_id)) or not (suites_root() / suite_id / "suite.json").exists():
                    return self._json(404, {"error": "no such suite"})
                if len(rest) == 1:
                    return self._json(200, suite_detail(suite_id))
                if rest[1] == "feed":
                    since = {}
                    for item in (query.get("since", [""])[0]).split(","):
                        if "." in item:
                            lane, seq = item.rsplit(".", 1)
                            since[lane] = int(seq) if seq.isdigit() else 0
                    return self._json(200, feed(suite_id, since))
                if rest[1] == "report" and len(rest) == 3:
                    report = suites_root() / suite_id / "lanes" / Path(rest[2]).name / "report.md"
                    return self._json(200, {"report": report.read_text(encoding="utf-8") if report.exists() else None})
            return self._json(404, {"error": "not found"})
        except Exception as error:  # noqa: BLE001
            return self._json(500, {"error": f"{type(error).__name__}: {error}"})

    def do_POST(self):  # noqa: N802
        origin = self.headers.get("origin") or ""
        port = self.server.server_address[1]
        if not self._host_ok() or origin not in (f"http://127.0.0.1:{port}", f"http://localhost:{port}"):
            return self._json(403, {"error": "only the suite page itself may start or stop runs"})
        length = int(self.headers.get("content-length") or 0)
        if length > MAX_POST_BYTES:
            # Never read an oversized body as {}: an empty start request would start a default suite.
            self.close_connection = True
            return self._json(413, {"error": f"request body over {MAX_POST_BYTES} bytes"})
        try:
            body = json.loads(self.rfile.read(length) or b"{}")
            if self.path == "/api/suites":
                return self._json(200, {"id": start_suite(body)})
            if self.path.startswith("/api/cases/") and self.path.endswith("/edit"):
                from redteam.cases.edits import EditError, save_edit
                from redteam.cases.history import all_rows

                base = unquote(self.path.split("/")[3])
                if base not in {r["id"] for r in all_rows()}:
                    return self._json(404, {"error": "no such case"})
                try:
                    return self._json(200, save_edit(base, body.get("yaml") if isinstance(body, dict) else None))
                except EditError as error:
                    return self._json(400, {"error": "the framework refused the edited case", "problems": error.problems})
            if self.path.startswith("/api/suites/") and self.path.endswith("/stop"):
                suite_id = self.path.split("/")[3]
                if not folder_name(unquote(suite_id)) or not (suites_root() / suite_id / "suite.json").exists():
                    return self._json(404, {"error": "no such suite"})
                return self._json(200, {"stopping": stop_running(suite_id)})
            return self._json(404, {"error": "not found"})
        except SuiteBusy as busy:
            return self._json(409, {"error": str(busy), "running": busy.holder})
        except Exception as error:  # noqa: BLE001
            return self._json(400, {"error": f"{type(error).__name__}: {error}"})

    def _download(self, name: str, body: bytes) -> None:
        self.send_response(200)
        self.send_header("content-type", "application/zip")
        self.send_header("content-disposition", f'attachment; filename="{name}"')
        self.send_header("content-length", str(len(body)))
        self.send_header("cache-control", "no-store")
        self.send_header("x-content-type-options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def _file(self, path: Path, ctype: str | None = None, csp: str | None = None) -> None:
        body = path.read_bytes()
        self.send_response(200)
        self.send_header("content-type", ctype or TYPES.get(path.suffix, "application/octet-stream"))
        self.send_header("content-length", str(len(body)))
        self.send_header("cache-control", "no-store")
        self.send_header("x-content-type-options", "nosniff")
        self.send_header("content-security-policy", csp or PAGE_CSP)
        self.end_headers()
        self.wfile.write(body)


class PageServer(ThreadingHTTPServer):
    # On Windows SO_REUSEADDR lets a second page server share the port, and the browser then reaches either one at
    # random (an old one creates suites with old code). One page per port: a second start fails instead.
    allow_reuse_address = sys.platform != "win32"
    daemon_threads = True


def serve(port: int = 8800) -> None:
    suites_root().mkdir(parents=True, exist_ok=True)
    try:
        server = PageServer(("127.0.0.1", port), Handler)
    except OSError as error:
        raise SystemExit(f"port {port} is already in use ({error.strerror or error}): a suite page is probably already running there. "
                         f"Open http://127.0.0.1:{port}, or stop that one (Ctrl+C in its terminal) and start this again.") from None
    print(f"suite page: http://127.0.0.1:{port}  (Ctrl+C stops the page; running suites keep going)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
