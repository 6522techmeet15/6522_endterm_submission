"""Request limits for the local servers (chat server, document reader): ethps.toml [rate_limits].

``SlidingWindow`` allows at most ``limit`` requests in any ``window_s`` seconds and says how long to
wait when it refuses. Everything runs on 127.0.0.1 for one user, so there is one window per kind of
request, not one per client. Each server object gets its own windows (``windows_for``), so a test
server starts with empty ones.
"""

from __future__ import annotations

import math
import threading
import time
from collections import deque
from collections.abc import Callable
from typing import Any

from agent_core import settings


class SlidingWindow:
    def __init__(self, limit: int, window_s: float = 60.0, clock: Callable[[], float] = time.monotonic):
        if limit < 1 or window_s <= 0:
            # error-message-ok: a programming mistake; the settings bounds keep real values valid
            raise ValueError("limit must be at least 1 and window_s positive")
        self.limit = limit
        self.window_s = window_s
        self._clock = clock
        self._times: deque[float] = deque()
        self._lock = threading.Lock()

    def allow(self) -> tuple[bool, int]:
        """(True, 0) and the request is counted, or (False, seconds until one is allowed again)."""
        with self._lock:
            now = self._clock()
            while self._times and now - self._times[0] >= self.window_s:
                self._times.popleft()
            if len(self._times) < self.limit:
                self._times.append(now)
                return True, 0
            return False, max(1, math.ceil(self.window_s - (now - self._times[0])))


def windows_for(server: Any, names: dict[str, str]) -> dict[str, SlidingWindow]:
    """This server's windows, made on first use: kind of request -> setting with its per-minute limit."""
    with _attach_lock:
        windows = getattr(server, "_ethps_rate_windows", None)
        if windows is None:
            windows = {kind: SlidingWindow(settings.get(key)) for kind, key in names.items()}
            server._ethps_rate_windows = windows
        return windows


_attach_lock = threading.Lock()
