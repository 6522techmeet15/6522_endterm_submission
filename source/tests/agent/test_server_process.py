"""server_common.server_process: the chat server and the reader take their port before loading models
(#90), and stop on SIGTERM/SIGHUP the way they do on Ctrl+C (#93)."""

import signal
import socket

import pytest

from agent_core import settings
from server_common import server_process


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def test_listen_binds_loopback_on_the_configured_port(monkeypatch: pytest.MonkeyPatch) -> None:
    port = free_port()
    monkeypatch.setitem(settings.overrides, "ports.chat_server", port)
    server = server_process.listen("ports.chat_server", "chat server")
    try:
        assert server.server_address == ("127.0.0.1", port)
    finally:
        server.server_close()


def test_a_taken_port_stops_at_once_with_the_fix(monkeypatch: pytest.MonkeyPatch) -> None:
    with socket.socket() as taken:
        taken.bind(("127.0.0.1", 0))
        taken.listen()
        port = taken.getsockname()[1]
        monkeypatch.setitem(settings.overrides, "ports.document_reader", port)
        with pytest.raises(SystemExit) as caught:
            server_process.listen("ports.document_reader", "document reader")
    message = str(caught.value.code)
    assert f"The document reader cannot use port {port}" in message
    assert "ports.document_reader" in message and "ETHPS_READER_PORT" in message


@pytest.mark.parametrize("name", ["SIGTERM", "SIGHUP"])
def test_stop_signals_become_keyboard_interrupt(name: str) -> None:
    number = getattr(signal, name, None)
    if number is None:
        pytest.skip(f"{name} does not exist on this system")
    saved = {n: signal.getsignal(n) for n in (signal.SIGTERM, getattr(signal, "SIGHUP", signal.SIGTERM))}
    try:
        server_process.stop_like_ctrl_c()
        with pytest.raises(KeyboardInterrupt):
            signal.raise_signal(number)
    finally:
        for n, handler in saved.items():
            signal.signal(n, handler)
