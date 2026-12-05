"""How the chat server and the document reader start and stop.

Their port is taken first: a port that cannot be used stops the server in a second, with a message that
says how to fix it, instead of a traceback after the models have loaded. SIGTERM and SIGHUP stop them the
way Ctrl+C does, so the model servers they started are stopped too.
"""

from __future__ import annotations

import signal
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from agent_core import settings

HOST = "127.0.0.1"  # always loopback


def listen(port_setting: str, name: str) -> ThreadingHTTPServer:
    """A server bound now to 127.0.0.1 on the ethps.toml port `port_setting` ("ports.chat_server"). Set its
    RequestHandlerClass before serve_forever(); nothing is answered until then. Exits when the port cannot
    be used: another program has it (on Windows too, where that is a permission error), or the system
    reserved it."""
    port = settings.get(port_setting)
    try:
        return ThreadingHTTPServer((HOST, port), BaseHTTPRequestHandler)
    except OSError:
        variables = " or ".join(settings.env_names(port_setting))
        sys.exit(
            f"The {name} cannot use port {port}: another program is using it, or the system reserved it. "
            f"Stop that program, or set {port_setting} in ethps.local.toml (or {variables}) to a free port, "
            "then restart."
        )


def stop_like_ctrl_c() -> None:
    """Turn SIGTERM (a launcher or service manager stopping the server) and SIGHUP (its terminal closed;
    not on Windows) into KeyboardInterrupt, so main()'s `finally` runs and stops llama-server and Ollama
    if this process started them. By default both signals end Python at once and leave those running."""

    def interrupt(signum: int, frame: object) -> None:
        raise KeyboardInterrupt

    for name in ("SIGTERM", "SIGHUP"):
        if (number := getattr(signal, name, None)) is not None:
            signal.signal(number, interrupt)
