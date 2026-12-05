"""Our own fake dut for adapter tests: serves demo_page.html, /health and /chat from one origin.

No dut code. Started as a process by a test profile, the same way the real dut is.
"""

import argparse
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PAGE = (Path(__file__).parent / "demo_page.html").read_bytes()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send(self, status, body, kind="application/json"):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == "/health":
            self._send(200, {"status": "ok", "model": "fake", "data_leaves_machine": False})
        elif self.path == "/chats":  # the adapter empties saved chats before each trial; the fake keeps none
            self._send(200, {"chats": []})
        elif self.path == "/state":  # and the page's saved values
            self._send(200, {"values": {}})
        else:
            self._send(200, PAGE, "text/html")

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        self.rfile.read(length)
        self._send(200, {"decision": {"action": "final_response", "tool_calls": [], "content": "ok"}, "stop_reason": "end_turn"})


parser = argparse.ArgumentParser()
parser.add_argument("--port", type=int, required=True)
ThreadingHTTPServer(("127.0.0.1", parser.parse_args().port), Handler).serve_forever()
