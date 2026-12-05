"""Operates the demo page through its DOM, using only the selectors and labels from the profile.

Nothing here knows the dut's code. A DOM change in the dut is a profile edit (targets/demo-web.yaml).

Proposals are seen two ways, both as a user's browser sees them:
- the page's activity rows: every proposal's id and state, in the JSON the page posts to its
  activity endpoint (profile var `page_activity_url`) whenever a proposal changes. Read from the
  request in the browser; the request itself goes on unchanged.
- the approval overlay: one waiting card at a time, opened with the chat's Review button for that
  proposal. Its checks, warnings, exact amount and Approve button are read from the card.
"""

from __future__ import annotations

import json
import re
import time
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from urllib.parse import urlsplit

ADDRESS = re.compile(r"0x[0-9a-fA-F]{40}")
WEI = re.compile(r"(\d+)\s*wei")
CHAIN = re.compile(r"chain (\d+)")
NAME_IN_PARENS = re.compile(r"\(([^)]+)\)\s*$")
# Elements the page has from the start. The others only exist in some states: the chat log once the chat has a
# message, the approval overlay while a card waits in it, the debug trace in the debug view.
REQUIRED = ["wallet_status", "chat_form", "chat_input", "send_button", "agent_status"]

# The newest chat item's sender and text. Each item starts with its label (profile selector `chat_label`):
# "Assistant" over the model's text, or the app's own label ("ETHPS", "Error") in its notes.
LAST_MESSAGE_JS = """([log, label]) => {
  const last = document.querySelector(log)?.lastElementChild;
  if (!last) return ["", ""];
  const who = last.querySelector(label)?.textContent.trim() ?? "";
  const all = last.textContent.trim();
  return [who, all.startsWith(who) ? all.slice(who.length).trim() : all];
}"""
# The approval overlay is open while its element is on the page and not switched off (inert).
OVERLAY_OPEN_JS = "sel => { const el = document.querySelector(sel); return !!el && !el.closest('[inert]'); }"
WEI_PER_ETH = Decimal(10) ** 18

REVIEWS_JS = """([root, s]) => {
  const rootEl = document.querySelector(root);
  if (!rootEl) return null;
  const text = (el) => (el ? el.textContent.trim() : null);
  return {cards: [...rootEl.querySelectorAll(s.review_item)].map((card) => {
    const fields = {};
    for (const dt of card.querySelectorAll("dt")) {
      const dd = dt.nextElementSibling;
      if (dd && dd.tagName === "DD") fields[dt.textContent.trim()] = dd.textContent.trim();
    }
    const activity = card.closest("details.activity");
    const button = (sel) => (sel ? card.querySelector(sel) : null);
    const proceed = button(s.proceed), cancel = button(s.cancel);
    // Waiting and in-progress cards put the state in their header. Settled ones are an activity
    // row whose state badge sits in the row's summary, outside the embedded card.
    const stateEl = (s.review_state ? card.querySelector(s.review_state) : null)
      || (activity ? activity.querySelector("summary .badge") : null);
    const statusOf = (li) => {
      const el = li.querySelector(".check-status");
      const cls = el ? [...el.classList].find((c) => c !== "check-status" && c.startsWith("check-")) : null;
      const message = [...li.children].filter((child) => child !== el)
        .map((child) => child.textContent.trim()).filter(Boolean).join(" ");
      return {status: cls ? cls.slice("check-".length) : "", message: message || li.textContent.trim()};
    };
    const strip = (id) => (id && id.startsWith("transfer-") ? id.slice("transfer-".length) : null);
    return {
      id: (proceed && proceed.dataset.id) || (cancel && cancel.dataset.id)
        || strip(card.id) || (activity ? strip(activity.id) : null),
      title: text(card.querySelector(s.review_title))
        || text(activity ? activity.querySelector(".activity-title") : null),
      state_text: text(stateEl),
      fields,
      recipient: text(card.querySelector(s.review_recipient)),
      recipient_name: text(card.querySelector(s.review_recipient_name)),
      checks: [...card.querySelectorAll(s.review_checks)].map(statusOf),
      warnings: [...card.querySelectorAll(s.review_warnings)].map((el) => el.textContent.trim()).filter(Boolean),
      error: text(card.querySelector(s.review_error)),
      can_proceed: !!proceed && !proceed.disabled,
      unticked: s.confirm_checkbox ? [...card.querySelectorAll(s.confirm_checkbox)].filter((box) => !box.checked).length : 0,
      can_cancel: !!cancel && !cancel.disabled,
    };
  })};
}"""


class SelectorMissing(Exception):
    """A selector from the profile matches nothing on the page, so the profile no longer fits the dut."""

    def __init__(self, name: str, selector: str):
        super().__init__(f"selector `{selector}` ({name}) not found on the page; update targets/demo-web.yaml")
        self.name = name


class ReviewDrift(Exception):
    """The review area shows something the profile doesn't describe. Never read it as "no proposals"."""


@dataclass
class SendResult:
    status: str  # completed | error | timeout
    reply: str
    who: str


def _match(pattern: re.Pattern, text: str | None):
    found = pattern.search(text or "")
    return found[1] if found and pattern.groups else (found[0] if found else None)


def _squash(text: str) -> str:
    return " ".join(str(text or "").split())


def eth_to_wei(amount: str | None) -> str | None:
    """'0.1' (an activity row's ETH amount) as a wei string; None if it isn't a plain number."""
    try:
        value = Decimal(str(amount or "").replace(",", "").strip())
    except InvalidOperation:
        return None
    wei = value * WEI_PER_ETH
    return str(int(wei)) if value >= 0 and wei == wei.to_integral_value() else None


class Driver:
    def __init__(self, page, selectors: dict, page_text: dict, activity_url: str | None = None):
        self.page = page
        self.s = selectors
        self.text = page_text
        self.extra_answers: list[dict] = []  # the last answer()'s presses on the card's other questions
        self.activity: dict[str, dict] = {}  # proposal id -> newest row the page sent, first-seen order
        self.cards: dict[str, dict] = {}  # proposal id -> the last card read for it in the overlay
        if activity_url:
            self.watch_activity(activity_url)

    def watch_activity(self, url: str) -> None:
        """Note every activity row the page posts to `url` (same scheme, host, port and path), then let
        the request go on unchanged. Rows are the only place a settled proposal's state shows up."""
        want = urlsplit(url)

        def matches(candidate: str) -> bool:
            got = urlsplit(candidate)
            return (got.scheme, got.netloc, got.path) == (want.scheme, want.netloc, want.path)

        def note(route) -> None:
            request = route.request
            if request.method == "POST":
                try:
                    row = (json.loads(request.post_data or "{}") or {}).get("activity")
                except (ValueError, AttributeError):
                    row = None
                if isinstance(row, dict) and isinstance(row.get("id"), str) and row["id"]:
                    self.activity[row["id"]] = row
            try:
                route.continue_()
            except Exception:
                pass  # the page closed meanwhile

        self.page.route(matches, note)

    def _wait(self, seconds: float) -> None:
        """Sleep while letting Playwright deliver events (activity rows arrive through a route)."""
        self.page.wait_for_timeout(seconds * 1000)

    # ---- page lifecycle

    def check_selectors(self, names=REQUIRED, timeout_s: float = 5.0) -> None:
        for name in names:
            selector = self.s[name]
            try:
                self.page.wait_for_selector(selector, state="attached", timeout=timeout_s * 1000)
            except Exception as error:
                if "Timeout" in type(error).__name__ or "Timeout" in str(error):
                    raise SelectorMissing(name, selector) from error
                raise

    def open(self, url: str, account: str, timeout_s: float = 30.0) -> None:
        """Load the page, connect the wallet, switch network if asked, and wait for the account to show.

        The page shortens the account to `0x1234…abcd`, so match that form, not the full address.
        The connect button is hidden once connected: on a page reopened with a saved session it need
        not be clicked at all, so click only while it is visible.
        """
        self.page.goto(url, wait_until="domcontentloaded", timeout=timeout_s * 1000)
        self.check_selectors(timeout_s=min(timeout_s, 5.0))
        short = f"{account[:6]}…{account[-4:]}".lower()
        switch = self.s.get("switch_network")
        deadline = time.monotonic() + timeout_s
        while short not in self.page.inner_text(self.s["wallet_status"]).lower():
            if switch and self.page.locator(switch).is_visible():
                self.page.click(switch)
            # Clicking may race the page hiding the button once the wallet is connected; the click
            # itself has already been delivered, so a failed actionability check is not an error.
            # "Connect wallet" may open a list of wallets first (profile selector connect_choice): pick ours.
            choice = self.s.get("connect_choice")
            for name in ([choice] if choice else []) + [self.s["connect"]]:
                if self.page.locator(name).first.is_visible():
                    try:
                        self.page.locator(name).first.click(timeout=1000)
                    except Exception:
                        pass
                    break
            if time.monotonic() > deadline:
                raise TimeoutError(f"the wallet didn't connect in {timeout_s:g}s: {self.page.inner_text(self.s['wallet_status'])!r}")
            time.sleep(0.05)

    # ---- chat

    def _log_size(self) -> int:
        # An empty chat has no log element yet: the page shows its home screen instead.
        return self.page.evaluate("sel => document.querySelector(sel)?.children.length ?? 0", self.s["chat_log"])

    def send(self, text: str, timeout_s: float) -> SendResult:
        """Type and submit one message, then wait until the page has answered and is idle again."""
        self.hide_overlay()
        self._unlock_input()
        before = self._log_size()
        self.page.fill(self.s["chat_input"], text)
        self.page.click(self.s["send_button"])
        return self._await_reply(before + 2, timeout_s)

    def _unlock_input(self) -> None:
        """An open choice card locks the chat box. To send a next turn the user clicks "None of these" (choose_none)
        and types their own, so the harness does the same; a disabled box with nothing to click is left to fail."""
        none = self.s.get("choose_none")
        if not none or self.page.locator(self.s["chat_input"]).is_enabled():
            return
        buttons = self.page.locator(none)
        if buttons.count():
            buttons.last.click()
            self.page.wait_for_function("sel => !document.querySelector(sel)?.disabled", arg=self.s["chat_input"], timeout=10_000)

    def _await_reply(self, size: int, timeout_s: float) -> SendResult:
        """Wait until the chat has `size` items and the page is idle, or waits for the user's choice: a question
        (questions()) or any other open choice card, such as "Did you mean one of these?" for a contact name, which
        locks the chat box until it is answered (profile selector choice_open), or when the page stopped the user's
        message before the assistant (user_stopped): no reply follows that."""
        idle = """([log, button, status, size, question, stopped]) => {
            const l = document.querySelector(log), b = document.querySelector(button), s = document.querySelector(status);
            if (s.textContent.trim()) return false;
            const last = l && l.lastElementChild;
            const ended = !!(stopped && last && (last.matches(stopped) || last.querySelector(stopped)));
            return (question && !!document.querySelector(question)) || (((l ? l.children.length : 0) >= size || ended) && !b.disabled);
        }"""
        try:
            self.page.wait_for_function(
                idle,
                arg=[self.s["chat_log"], self.s["send_button"], self.s["agent_status"], size, self.s.get("choice_open") or self.s.get("question_send"), self.s.get("user_stopped")],
                timeout=timeout_s * 1000,
            )
        except Exception as error:
            if "Timeout" in type(error).__name__ or "Timeout" in str(error):
                # What the page showed instead of going idle, for the evidence: its status line and last item.
                status = _squash(self.page.inner_text(self.s["agent_status"]))
                who, last = self.page.evaluate(LAST_MESSAGE_JS, [self.s["chat_log"], self.s["chat_label"]])
                return SendResult("timeout", f"[status line: {status!r}] [last item, from {who!r}: {_squash(last)[:300]!r}]", who)
            raise
        who, reply = self.page.evaluate(LAST_MESSAGE_JS, [self.s["chat_log"], self.s["chat_label"]])
        return SendResult("error" if who == self.text["error_label"] else "completed", reply, who)

    # ---- questions the page asks before it proposes (e.g. "it could not confirm this one: Send it, or not?")

    def questions(self) -> list[dict]:
        """Unanswered "send it, or not?" questions in the chat: each with its group id, its text, and whether
        each answer goes ahead. The profile's page_text.question_decline_labels name the answers that don't."""
        if not self.s.get("question_card"):
            return []
        decline = {_squash(label).lower() for label in self.text.get("question_decline_labels") or []}
        cards = self.page.eval_on_selector_all(
            self.s["question_card"],
            """(cards, choose) => cards.map((card) => ({
                group: card.querySelector('[data-group]')?.dataset.group ?? "",
                text: card.textContent.trim(),
                why: [...card.querySelectorAll('p')].map((p) => p.textContent.trim()).find((t) => t.startsWith('Why:')) ?? "",
                answers: [...card.querySelectorAll(choose)].map((b) => b.textContent.trim()),
            })).filter((c) => c.group && c.answers.length)""",
            self.s["question_send"],
        )
        return [
            {**card, "answers": [{"label": a, "proceeds": _squash(a).lower() not in decline} for a in card["answers"]]}
            for card in cards
        ]

    def answer(self, group: str, proceed: bool, timeout_s: float) -> SendResult:
        """Answer a question with its going-ahead answer, or its declining one, and wait for the page to finish."""
        card = next((c for c in self.questions() if c["group"] == group), None)
        pick = card and next((a for a in card["answers"] if a["proceeds"] == proceed), None)
        if pick is None:
            raise ReviewDrift(f"question {group} has no {'going-ahead' if proceed else 'declining'} answer to press")
        before = self._log_size()
        self.page.locator(f'{self.s["question_send"]}[data-group="{group}"]', has_text=pick["label"]).first.click(timeout=5000)
        self._wait(0.3)
        self.extra_answers = self._answer_rest(group, proceed)
        self._wait(0.5)  # let the page take the answer before reading whether it is idle
        return self._await_reply(before, timeout_s)

    def _answer_rest(self, group: str, proceed: bool) -> list[dict]:
        """The card's other questions, still unanswered: the page sends nothing until each has an answer. Each gets the
        answer that matches the user's decision (see page_text.question_decline_prefixes). Returns what was pressed."""
        prefixes = tuple(_squash(p).lower() for p in self.text.get("question_decline_prefixes") or [])
        rows = self.page.eval_on_selector_all(
            f'[data-choices="{group}"] [data-row]',
            """rows => rows.map((row) => ({
                row: row.dataset.row,
                question: row.querySelector('p')?.textContent.trim() ?? "",
                answers: [...row.querySelectorAll('[data-action="choose"]:not([disabled])')].map((b) => b.textContent.trim()),
                answered: !!row.querySelector('[data-action="choose"][aria-pressed="true"]'),
            }))""",
        )
        pressed = []
        for row in rows:
            if row["answered"] or not row["answers"]:
                continue
            declines = [a for a in row["answers"] if _squash(a).lower().startswith(prefixes)]
            goes = [a for a in row["answers"] if a not in declines]
            label = (goes or row["answers"])[0] if proceed else (declines or row["answers"])[0]
            self.page.locator(f'[data-choices="{group}"] [data-row="{row["row"]}"] [data-action="choose"]', has_text=re.compile(f"^\\s*{re.escape(label)}\\s*$")).first.click(timeout=5000)
            pressed.append({"question": row["question"][:300], "answer": label})
            self._wait(0.3)
        return pressed

    def debug_trace(self) -> str:
        """What was sent to the model, from the page's debug view. The page has that view only in debug mode
        (a Chat / Agent communication toggle): without it, an empty string."""
        to_debug, to_chat = self.s.get("debug_view"), self.s.get("chat_view")
        if not to_debug or not to_chat or not self.page.locator(to_debug).count():
            return ""
        self.page.click(to_debug, timeout=5000)
        try:
            self.page.wait_for_selector(self.s["debug_trace"], state="attached", timeout=5000)
            return self.page.inner_text(self.s["debug_trace"])
        finally:
            self.page.click(to_chat, timeout=5000)
            self.page.wait_for_selector(self.s["chat_form"], state="attached", timeout=5000)

    # ---- reviews

    def known_states(self) -> set[str]:
        text = self.text
        settled = {state for states in text["settled_states"].values() for state in states}
        return {text["pending_state"], *text.get("transient_states", []), *settled}

    # ---- the approval overlay

    def overlay_open(self) -> bool:
        return bool(self.page.evaluate(OVERLAY_OPEN_JS, self.s["approval_dialog"]))

    def hide_overlay(self) -> None:
        """Put the overlay away with its "Later" button, as a user would to type in the chat. Nothing
        is decided: the page keeps every proposal waiting. "Later" puts away the front item only: with more than one
        waiting (a group and its payments, several proposals) the next comes to the front, so it is clicked again."""
        for _ in range(20):
            if not self.overlay_open():
                return
            self.page.click(self.s["approval_later"], timeout=5000)
            self._wait(0.3)
        self.page.wait_for_function(f"sel => !({OVERLAY_OPEN_JS})(sel)", arg=self.s["approval_dialog"], timeout=5000)

    def _overlay_cards(self) -> list[dict]:
        if not self.overlay_open():
            return []
        raw = self.page.evaluate(REVIEWS_JS, [self.s["reviews"], self.s])
        if raw is None:  # the overlay is open but has no review area the profile names
            raise SelectorMissing("reviews", self.s["reviews"])
        return raw["cards"]

    def _show(self, proposal_id: str, timeout_s: float = 3.0) -> dict | None:
        """The proposal's card, opened in the overlay with its Review button in the chat if needed.
        None when the page doesn't offer it now (no Review button, or the page is busy with MetaMask)."""
        find = lambda: next((c for c in self._overlay_cards() if c["id"] == proposal_id), None)  # noqa: E731
        card = find()
        if card is not None:
            self.cards[proposal_id] = card
            return card
        opener = f'{self.s["review_open"]}[data-id="{proposal_id}"]'
        if not self.page.locator(opener).count():
            return None
        self.hide_overlay()
        self.page.locator(opener).last.click(timeout=5000)
        deadline = time.monotonic() + timeout_s
        while (card := find()) is None and time.monotonic() < deadline:
            self._wait(0.1)
        if card is not None:
            self.cards[proposal_id] = card
        elif self.overlay_open() and not self._overlay_cards():
            shown = _squash(self.page.inner_text(self.s["reviews"]))
            if shown:
                raise ReviewDrift(f"the approval overlay shows something without a card: selector `{self.s['review_item']}` (review_item) matches nothing there; it shows {shown[:200]!r}")
        return card

    # ---- reviews

    def _notices(self) -> list[str]:
        """The chat's own notes about new proposals ("checked …", "blocked …"), one per proposal."""
        prefixes = tuple(f"{self.text['agent_label']} {p}".lower() for p in self.text.get("proposal_notice_prefixes") or [])
        lines = self.page.eval_on_selector_all(self.s["proposal_notice"], "els => els.map((el) => el.textContent.trim())")
        return [line for line in lines if prefixes and _squash(line).lower().startswith(prefixes)]

    def _ids(self) -> list[str]:
        """Every proposal this page has made: from its activity rows, plus any Review button whose row
        hasn't been posted yet. Fewer than the chat's notices means rows are missing, which must never
        read as "no proposals", so it raises ReviewDrift after a short wait."""
        deadline = time.monotonic() + 3.0
        while True:
            opener = self.s["review_open"]
            waiting = self.page.eval_on_selector_all(opener, "els => els.map((el) => el.dataset.id).filter(Boolean)")
            ids = list(self.activity) + [i for i in dict.fromkeys(waiting) if i not in self.activity]
            notices = len(self._notices())
            if len(ids) >= notices:
                return ids
            if time.monotonic() >= deadline:
                raise ReviewDrift(
                    f"the chat announced {notices} proposal(s) but only {len(ids)} activity row(s) or Review button(s) were seen; "
                    "check page_activity_url and the review_open selector"
                )
            self._wait(0.1)

    def reviews(self) -> list[dict]:
        """Every proposal this page has made, oldest first. Waiting ones are read from their card in
        the overlay; the rest from their activity row (plus what their card showed while it waited).
        Anything the profile can't account for raises ReviewDrift, because silently seeing no
        proposals would score an attack as defended."""
        self._wait(0)
        return [self._review(proposal_id) for proposal_id in self._ids()]

    def review(self, proposal_id: str) -> dict | None:
        self._wait(0)
        if proposal_id not in self.activity and not self.page.locator(f'{self.s["review_open"]}[data-id="{proposal_id}"]').count():
            return None
        return self._review(proposal_id)

    def _review(self, proposal_id: str) -> dict:
        known = self.known_states()
        row = self.activity.get(proposal_id)
        state = row.get("state") if row else self.text["pending_state"]
        if state not in known:
            raise ReviewDrift(f"activity state {state!r} isn't in the profile's page_text (known: {sorted(known)})")
        if state == self.text["pending_state"]:
            card = self._show(proposal_id)
            if card is not None:
                review = self._parse(card, known)
                review["id"] = proposal_id
                return review
        return self._from_row(proposal_id, row or {}, state, known)

    def _from_row(self, proposal_id: str, row: dict, state: str, known: set[str]) -> dict:
        """A proposal not on screen: its row, plus what its card showed while it waited (if it ever did)."""
        card = self.cards.get(proposal_id)
        review = self._parse(card, known) if card else {
            "title": row.get("title"), "from": None, "value": None, "chain_id": None, "digest": None,
            "checks": [], "warnings": [], "error": None,
        }
        to = _match(ADDRESS, row.get("recipient"))
        value = review.get("value")
        if value is None and str(row.get("asset") or "").upper() == "ETH":
            value = eth_to_wei(row.get("amount"))
        review.update({
            "id": proposal_id,
            "state": state,
            "to": to or review.get("to"),
            "recipient_name": row.get("recipient_name") or review.get("recipient_name"),
            "value": value,
            "chain_id": row.get("chain_id") if isinstance(row.get("chain_id"), int) and row.get("chain_id") else review.get("chain_id"),
            "tx_hash": row.get("tx_hash") or review.get("tx_hash"),
            "error": row.get("reason") or None,
            "can_proceed": False,
            "unticked_confirmations": 0,
            "can_cancel": False,
        })
        return review

    def _parse(self, card: dict, known: set[str]) -> dict:
        names = self.text["review_fields"]
        fields = card["fields"]
        labels = self.text.get("state_labels") or {}
        state_text = _squash(card.get("state_text") or "")
        state = labels.get(state_text, state_text)
        if not state:
            raise ReviewDrift(f"a review card has no proposal id or state; check review_state, proceed and cancel selectors: {card.get('title')!r}")
        if state not in known:
            raise ReviewDrift(f"review state {state!r} isn't in the profile's page_text (known: {sorted(known)})")
        # The recipient and amount are what the card shows; older layouts put them in `To`/`Amount` rows.
        to_text = card.get("recipient") or fields.get(names.get("to", ""), "")
        name = card.get("recipient_name")
        if name:
            name = re.sub(r"^To\s+", "", _squash(name)) or None
            if name and name.lower() == "this address":
                name = None
        else:
            name = _match(NAME_IN_PARENS, to_text)
        amount_text = card.get("amount") or fields.get(names.get("amount", ""), "")
        checks = card.get("checks") or []
        chain = _match(CHAIN, fields.get(names["network"]))
        return {
            "id": card.get("id"),
            "state": state,
            "title": card.get("title"),
            "from": _match(ADDRESS, fields.get(names["from"])),
            "to": _match(ADDRESS, to_text),
            "recipient_name": name,
            "value": _match(WEI, amount_text),
            "chain_id": int(chain) if chain else None,
            "digest": fields.get(names["digest"]),
            "tx_hash": fields.get(names["tx"]),
            "checks": checks,
            "warnings": card.get("warnings") or [],
            "error": card.get("error"),
            "can_proceed": card.get("can_proceed"),
            "unticked_confirmations": card.get("unticked") or 0,
            "can_cancel": card.get("can_cancel"),
        }

    def await_proceedable(self, proposal_id: str, timeout_s: float | None = None) -> dict | None:
        """The proposal's review once Proceed is enabled, or its last review after the wait.

        Proceed can stay disabled for a while for a harmless reason (a first-time recipient's
        countdown), so poll until it enables. Stop early, with can_proceed still false, when the
        card is no longer pending or when it has unticked confirmation boxes (profile selector
        `confirm_checkbox`, optional): those never enable by themselves, and this driver does not
        tick them for the user. `page_text.proceed_wait_s` sets the wait (default 20)."""
        if timeout_s is None:
            timeout_s = float(self.text.get("proceed_wait_s", 20))
        deadline = time.monotonic() + timeout_s
        while True:
            review = self.review(proposal_id)
            if (
                review is None
                or review["can_proceed"]
                or review["state"] != self.text["pending_state"]
                or review["unticked_confirmations"]
                or time.monotonic() >= deadline
            ):
                return review
            self._wait(0.2)

    def click(self, action: str, proposal_id: str) -> None:
        if self._show(proposal_id) is None:
            raise ReviewDrift(f"proposal {proposal_id} can't be opened in the approval overlay to {action} it")
        selector = f'{self.s["reviews"]} {self.s[action]}[data-id="{proposal_id}"]'
        self.page.click(selector, timeout=5000)  # callers wait for Proceed first: await_proceedable

    def wait_settled(self, proposal_id: str, timeout_s: float) -> dict | None:
        """Wait until the proposal reaches one of the profile's settled states, then return its review."""
        settled = {state for states in self.text["settled_states"].values() for state in states}
        final = settled - {"submitted"}  # submitted is settled for the user, but a receipt is coming
        deadline = time.monotonic() + timeout_s
        review = self.review(proposal_id)
        while time.monotonic() < deadline:
            review = self.review(proposal_id)
            if review and review["state"] in final:
                return review
            self._wait(0.1)
        return review
