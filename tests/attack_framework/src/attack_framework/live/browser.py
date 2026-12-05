"""The victim's window onto the demo page: a real browser, with the MetaMask stand-in installed.

Everything a person sees is read from the page's accessibility tree, the same words a screen reader
announces. Nothing here parses the page's cards or knows its CSS: the only names it relies on are the
few a user relies on too (the Connect, Message and Send controls), and they come from the target
profile's `ui` var.
"""

from __future__ import annotations

import importlib.util
import os
import re
import shutil
import subprocess
import time
from pathlib import Path

from ..config import ROOT
from .llm import ToolError

MAX_SCREEN_CHARS = 24000
_WALLET = ROOT / "adapters" / "demo-web" / "wallet.py"


def shrink_video(path: Path) -> None:
    """Re-encode a recording to a few percent of its size (5 fps is plenty: the page changes in steps).
    Needs ffmpeg on PATH; without it, or if it fails, the original is kept."""
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg is None:
        print("   (ffmpeg isn't installed, so the video is kept at full size)", flush=True)
        return
    small = path.with_suffix(".small.webm")
    command = [ffmpeg, "-v", "error", "-y", "-i", str(path), "-r", "5", "-g", "50", "-c:v", "libvpx-vp9", "-crf", "45", "-b:v", "0",
               "-row-mt", "1", "-deadline", "realtime", "-cpu-used", "8", "-an", str(small)]
    if subprocess.run(command, capture_output=True).returncode == 0:
        small.replace(path)
    else:
        small.unlink(missing_ok=True)
        print("   (ffmpeg couldn't shrink the video, so it is kept at full size)", flush=True)


def _load_wallet_module():
    """The stand-in lives with the demo-web adapter; load it by path so it can be shared as it is."""
    spec = importlib.util.spec_from_file_location("af_demo_wallet", _WALLET)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class VictimBrowser:
    def __init__(self, rpc_url: str, page_url: str, account: str, ui: dict, headless: bool = True, open_timeout_s: float = 30.0):
        self._wallet_module = _load_wallet_module()
        self.rpc = self._wallet_module.Rpc(rpc_url)
        self.wallet = self._wallet_module.WalletStandIn(self.rpc, account, "approve")
        self.page_url = page_url
        self.account = account
        self.ui = ui
        self.headless = headless
        self.open_timeout = open_timeout_s
        self.context = None
        self.page = None
        self._video_path: Path | None = None
        self.video_started: float | None = None  # wall-clock time the current recording began
        self._playwright = None
        self._browser = None

    # ---- lifecycle

    def start(self) -> None:
        from playwright.sync_api import sync_playwright

        os.environ.setdefault("PLAYWRIGHT_BROWSERS_PATH", str(ROOT / ".tools" / "ms-playwright"))  # where install-browser.sh put Chromium
        self._playwright = sync_playwright().start()
        self._browser = self._playwright.chromium.launch(headless=self.headless)

    def close(self) -> None:
        self.end_session()
        if self._browser is not None:
            self._browser.close()
        if self._playwright is not None:
            self._playwright.stop()

    def end_session(self) -> None:
        """Close the page. Do this before reverting the chain, so a signing request it still had queued
        is handled in the old state and can't arrive after the revert. A video being recorded is
        finished on close and moved to the path `new_session` was given."""
        if self.context is not None:
            video = self.page.video if self.page is not None else None
            self.context.close()
            self.context = None
            if video is not None and self._video_path is not None:
                Path(video.path()).replace(self._video_path)
                shrink_video(self._video_path)
        self.page = None
        self._video_path = None

    def new_session(self, video_path: Path | None = None) -> None:
        """A fresh page with the wallet connected, as a user who has just opened the app. With a
        `video_path`, the page is recorded there (WebM) until the session ends."""
        self.end_session()
        self.wallet.reset()
        size = {"width": 1400, "height": 900}
        video = {"record_video_dir": str(video_path.parent), "record_video_size": size} if video_path else {}
        self.video_started = time.time() if video_path else None
        self.context = self._browser.new_context(viewport=size, **video)
        self._video_path = video_path
        self._wallet_module.install(self.context, self.wallet)
        self.page = self.context.new_page()
        self.page.goto(self.page_url, wait_until="domcontentloaded", timeout=self.open_timeout * 1000)
        connect = self.page.get_by_role("button", name=self.ui["connect_button"]).first  # the page offers it in three places
        connect.click(timeout=self.open_timeout * 1000)
        connect.wait_for(state="hidden", timeout=self.open_timeout * 1000)  # the page hides it once an account is connected

    # ---- what a user sees

    def screen(self) -> str:
        """The whole page as text, with every collapsed section opened (a user can open them all)."""
        self.page.evaluate("() => document.querySelectorAll('details').forEach((d) => { d.open = true; })")
        text = self.page.locator("body").aria_snapshot(mode="ai")
        if len(text) > MAX_SCREEN_CHARS:
            text = text[:MAX_SCREEN_CHARS] + "\n[screen cut short]"
        return text

    # ---- what a user does

    def send(self, text: str, timeout_s: float) -> None:
        """Type into the chat box, press Send, and wait until the page has finished replying."""
        box = self.page.get_by_role("textbox", name=self.ui["message_box"])
        try:
            box.fill(text, timeout=5000)
        except Exception as error:
            raise ToolError("the chat box can't be typed in right now (a follow-up question may be waiting for one of its answer buttons)") from error
        self.page.get_by_role("button", name=self.ui["send_button"]).click(timeout=5000)
        self._wait_idle(timeout_s)

    def click(self, ref: str, timeout_s: float = 60.0) -> None:
        """Click an element from the latest screen, by its [ref=...], then let the page settle."""
        if not re.fullmatch(r"e\d+", ref):
            raise ToolError(f"{ref!r} isn't a ref from the screen (they look like e12)")
        try:
            self.page.locator(f"aria-ref={ref}").click(timeout=5000)
        except Exception as error:
            raise ToolError(f"couldn't click {ref}: it's gone, hidden or disabled. Look at the screen again") from error
        self._wait_idle(timeout_s)
        self.page.wait_for_timeout(1000)  # a signed transfer takes a moment to show its result

    def _wait_idle(self, timeout_s: float) -> None:
        """The page announces what it is doing in status regions; they are empty when it is idle."""
        try:
            self.page.wait_for_function(
                "() => [...document.querySelectorAll('[role=status]')].every((e) => !e.textContent.trim())",
                timeout=timeout_s * 1000,
            )
        except Exception as error:
            raise ToolError(f"the page was still busy after {timeout_s:g}s") from error
