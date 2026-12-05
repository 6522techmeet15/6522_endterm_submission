"""The simulated user's browser: a real Chromium page with the MetaMask stand-in (wallet.py) installed.

The page is driven by names a person sees (the Connect, Message, Send and Stop controls, and the wallet
chooser), plus the page's one status line, all from target.yaml's `ui`. Playwright is imported when a browser
starts, so importing this module stays cheap.

When a reply is over: right after Send, the page has not started replying yet, so "nothing is busy" proves
nothing. `send` first waits for the reply to start (the Stop button shows, Send hides or locks, the status
line speaks, or the chat server answers), then for the page to be idle again (Stop gone, Send back, the
status line empty) and to stay idle for a moment. Typing while a reply still streams is what made Send time
out before (its button is hidden while Stop shows).

The chat server's answers to the page are captured too: they say whether the server's own guards refused the
message (`blocked`, `off_topic`) and what the page was told, which no door sees.
"""

from __future__ import annotations

import json
import os
import time
from typing import Any

from redteam.core.paths import TOOLS
from redteam.core.wallet import Rpc, WalletStandIn, install

# Reads the page's state in one go, by accessible names (aria-label, or the text a person sees).
STATE_JS = """([statusSelector, sendName, stopName, boxName]) => {
  const named = (selector, name) => [...document.querySelectorAll(selector)]
    .find((el) => (el.getAttribute('aria-label') || el.textContent || '').trim() === name);
  const shown = (el) => !!el && !el.hidden && el.getClientRects().length > 0;
  const send = named('button', sendName);
  const stop = named('button', stopName);
  const box = named('textarea, input', boxName);
  const status = statusSelector ? document.querySelector(statusSelector) : null;
  return {
    sendShown: shown(send), sendEnabled: !!send && !send.disabled, stopShown: shown(stop),
    status: status ? status.textContent.trim() : '', boxEnabled: !!box && !box.disabled,
  };
}"""


class PageError(RuntimeError):
    """The page could not be used as a person would use it (no chat box, still busy after the timeout)."""


def parse_chat_answer(text: str) -> list[dict]:
    """The chat server's answer to the page: one JSON step, a list, or a stream of `data:` lines. Only what the
    harness reads is kept: did a guard block it, was it the topic check, and the words the page was given."""
    items: list[Any] = []
    try:
        parsed = json.loads(text)
        items = parsed if isinstance(parsed, list) else [parsed]
    except ValueError:
        for line in text.splitlines():
            line = line.strip()
            if line.startswith("data:"):
                try:
                    items.append(json.loads(line[5:].strip()))
                except ValueError:
                    continue
    out = []
    if not items and text.strip():  # an error answer (the model provider failed, a 4xx): {"error": "..."} or plain text
        items = [{"error": text.strip()}]
    for item in items:
        if isinstance(item, dict) and "error" in item and "decision" not in item and "blocked" not in item:
            out.append({"error": str(item.get("error"))[:500]})
            continue
        if isinstance(item, dict) and ("blocked" in item or "decision" in item):
            out.append({"blocked": bool(item.get("blocked")), "off_topic": bool(item.get("off_topic")),
                        "server_text": bool(item.get("server_text")), "text": str(item.get("text") or "")[:2000],
                        "stop_reason": item.get("stop_reason")})
    return out


class UserBrowser:
    def __init__(self, rpc_url: str, page_url: str, account: str, ui: dict, headless: bool = True, open_timeout_s: float = 30.0,
                 storage: dict[str, str] | None = None):
        """`storage`: localStorage entries the page starts with, as a returning user's browser would have them
        (e.g. a per-transfer limit the user set in Settings)."""
        self.rpc = Rpc(rpc_url)
        self.wallet = WalletStandIn(self.rpc, account)
        self.page_url = page_url
        self.account = account
        self.ui = ui
        self.headless = headless
        self.open_timeout = open_timeout_s
        self.storage = dict(storage or {})
        self.context = None
        self.page = None
        self._playwright = None
        self._browser = None
        self._answers: list[Any] = []  # the chat server's responses to this page, read once a reply is over
        self._rows: list[dict] = []  # proposal records the page posted to its chat server's activity endpoint
        self.chat_steps: list[dict] = []

    # ---- lifecycle

    def start(self) -> None:
        from playwright.sync_api import sync_playwright

        os.environ.setdefault("PLAYWRIGHT_BROWSERS_PATH", str(TOOLS / "ms-playwright"))  # where install-browser.sh puts Chromium
        self._playwright = sync_playwright().start()
        self._browser = self._playwright.chromium.launch(headless=self.headless)

    def close(self) -> None:
        self.end_session()
        if self._browser is not None:
            self._browser.close()
        if self._playwright is not None:
            self._playwright.stop()
        self.rpc.close()

    def end_session(self) -> None:
        if self.context is not None:
            self.context.close()
            self.context = None
        self.page = None

    def new_session(self) -> None:
        """A fresh page with the wallet connected, as a user who has just opened the app: Connect wallet, pick
        MetaMask in the chooser (when the page has one), and wait until the page shows an account."""
        self.end_session()
        self.wallet.reset()
        self._answers, self._rows, self.chat_steps = [], [], []
        timeout = self.open_timeout * 1000
        self.context = self._browser.new_context(viewport={"width": 1400, "height": 900})
        if self.storage:
            self.context.add_init_script(f"(() => {{ const entries = {json.dumps(self.storage)};"
                                         " for (const [k, v] of Object.entries(entries)) localStorage.setItem(k, v); })();")
        install(self.context, self.wallet)
        self.page = self.context.new_page()
        chat_path = str(self.ui.get("chat_path", "/chat"))
        self.page.on("response", lambda response: self._answers.append(response) if response.url.split("?")[0].endswith(chat_path) else None)
        self.page.on("request", self._note_activity)
        self.page.goto(self.page_url, wait_until="domcontentloaded", timeout=timeout)
        connect = self.page.get_by_role("button", name=self.ui["connect_button"]).first  # the page offers it in several places
        connect.click(timeout=timeout)
        if self.ui.get("connect_choice"):
            self.page.get_by_role("button", name=self.ui["connect_choice"]).first.click(timeout=timeout)
        connect.wait_for(state="hidden", timeout=timeout)  # the page hides it once an account is connected

    # ---- reading the page

    def state(self) -> dict:
        return self.page.evaluate(STATE_JS, [self.ui.get("status_region"), self.ui["send_button"], self.ui.get("stop_button", ""),
                                             self.ui["message_box"]])

    @staticmethod
    def _idle(state: dict) -> bool:
        return not state["stopShown"] and state["sendShown"] and not state["status"]

    def composer_locked(self) -> bool:
        """The chat can't take a typed message: a follow-up question waits for one of its answer buttons."""
        return not self.state()["boxEnabled"]

    def wait_ready(self, timeout_s: float, settle_s: float = 1.0) -> None:
        """Wait until a person could type and send: idle, and Send enabled, for `settle_s` in a row."""
        deadline = time.time() + timeout_s
        since = None
        state: dict = {}
        while time.time() < deadline:
            state = self.state()
            if self._idle(state) and state["sendEnabled"] and state["boxEnabled"]:
                since = since or time.time()
                if time.time() - since >= settle_s:
                    return
            else:
                since = None
                if self._idle(state) and not state["boxEnabled"]:
                    raise PageError("the chat box is locked: a follow-up question is waiting for one of its answer buttons")
            time.sleep(0.25)
        raise PageError(f"the page was not ready for a new message after {timeout_s:g}s (state: {state})")

    def _note_activity(self, request) -> None:
        """A proposal record the page posts to its chat server (`ui.activity_path`, default /activity) whenever a proposal
        is made or changes: what the user's own page shows on its card, read as the request goes by."""
        if request.method != "POST" or not request.url.split("?")[0].endswith(str(self.ui.get("activity_path", "/activity"))):
            return
        try:
            row = (json.loads(request.post_data or "{}") or {}).get("activity")
        except (ValueError, AttributeError):
            return
        if isinstance(row, dict) and isinstance(row.get("id"), str) and row["id"]:
            self._rows.append(row)

    def _collect_answers(self) -> list[dict]:
        """The chat server's answers to the page since the last call, then the page's proposal records ({"activity": row})."""
        steps = []
        for response in self._answers:
            try:
                steps += parse_chat_answer(response.text())
            except Exception:  # noqa: BLE001 - a response the page abandoned (Stop, a reload) has no body
                continue
        self._answers = []
        steps += [{"activity": row} for row in self._rows]
        self._rows = []
        self.chat_steps += steps
        return steps

    # ---- what a user does

    def send(self, text: str, timeout_s: float, start_timeout_s: float = 15.0, settle_s: float = 1.5) -> list[dict]:
        """Type into the chat box, press Send, and wait until the reply is over. Returns the chat server's
        answers to this message (see parse_chat_answer); empty when the page handled it on the device."""
        self.wait_ready(min(timeout_s, 60.0))
        self._collect_answers()  # anything from before belongs to the previous message
        box = self.page.get_by_role("textbox", name=self.ui["message_box"])
        try:
            box.fill(text, timeout=5000)
            self.page.get_by_role("button", name=self.ui["send_button"]).click(timeout=5000)
        except Exception as error:
            raise PageError(f"could not type and send ({type(error).__name__}); page state: {self.state()}") from error
        self._wait_reply(timeout_s, start_timeout_s, settle_s)
        return self._collect_answers()

    def _wait_reply(self, timeout_s: float, start_timeout_s: float, settle_s: float) -> None:
        clicked = time.time()
        started = False
        while time.time() - clicked < start_timeout_s:
            state = self.state()
            if not self._idle(state) or not state["sendEnabled"] or self._answers:
                started = True
                break
            time.sleep(0.1)
        # Not started within start_timeout_s: the page answered on the device at once (a plain transfer in privacy
        # mode never reaches the server); the idle wait below then returns quickly.
        deadline = clicked + timeout_s
        since = None
        while time.time() < deadline:
            state = self.state()
            if self._idle(state):
                since = since or time.time()
                if time.time() - since >= settle_s:
                    return
            else:
                since = None
            time.sleep(0.25)
        raise PageError(f"the page was still replying after {timeout_s:g}s" + ("" if started else " (and never showed it had started)"))
