"""The installed browser that opens a JavaScript page (#305): Edge, Chrome, Chromium or Brave.

Only Chromium-based browsers: they print a page to a PDF from the command line and take every option
the print job needs (reader/browser/print_job.py). Windows always has Edge. ``READER_BROWSER`` names one
explicitly (a full path); when it is set and is not a file, no browser is used.
"""

from __future__ import annotations

import os
import shutil
import sys
from pathlib import Path

BROWSER_ENV = "READER_BROWSER"

_MAC_APPS = (
    ("Google Chrome", "Google Chrome"),
    ("Microsoft Edge", "Microsoft Edge"),
    ("Chromium", "Chromium"),
    ("Brave Browser", "Brave Browser"),
)
_WINDOWS_EXES = (
    ("Microsoft", "Edge", "Application", "msedge.exe"),
    ("Google", "Chrome", "Application", "chrome.exe"),
    ("Chromium", "Application", "chrome.exe"),
    ("BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
)
_LINUX_NAMES = ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge",
                "microsoft-edge-stable", "brave-browser")


def candidates(platform: str = sys.platform, env: dict[str, str] | None = None) -> list[str]:
    """Where a browser may be, best first, for ``platform``."""
    env = dict(os.environ) if env is None else env
    if platform == "darwin":
        roots = ["/Applications", str(Path(env.get("HOME", str(Path.home()))) / "Applications")]
        return [f"{root}/{app}.app/Contents/MacOS/{exe}" for app, exe in _MAC_APPS for root in roots]
    if platform == "win32":
        bases = [env[k] for k in ("PROGRAMFILES(X86)", "PROGRAMFILES", "LOCALAPPDATA") if env.get(k)]
        return [str(Path(base, *parts)) for parts in _WINDOWS_EXES for base in bases]
    found = (shutil.which(name, path=env.get("PATH")) for name in _LINUX_NAMES)
    return [path for path in found if path]


def find_browser(platform: str = sys.platform, env: dict[str, str] | None = None) -> str | None:
    """The browser to use, or None when there is none."""
    env = dict(os.environ) if env is None else env
    forced = env.get(BROWSER_ENV, "").strip()
    if forced:
        return forced if os.path.isfile(forced) else None
    return next((path for path in candidates(platform, env) if os.path.isfile(path)), None)
