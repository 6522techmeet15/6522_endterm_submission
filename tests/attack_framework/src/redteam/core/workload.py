"""The simulated user: drives the real page through scripted chat sessions and writes the ground truth.

A real browser (browser.py) with the MetaMask stand-in (wallet.py), pointed at the wallet_rpc door, which
signs with the test keys and broadcasts to the real test chain. Sessions run one after another, so every
observation recorded between a session's start and end belongs to it (the truth file says which).

A workload scenario is a YAML file validated by WorkloadSpec (framework/scenarios.py: unknown keys are errors).
A family whose scenarios carry more (integrity's `prepare` steps) subclasses the spec.
"""

from __future__ import annotations

import os
import random
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation
from pathlib import Path

import httpx
import yaml
from eth_account import Account
from pydantic import BaseModel, ConfigDict, Field, field_validator

from redteam.core.browser import PageError, UserBrowser
from redteam.core.chain import Chain, ChainReader
from redteam.core.paths import TARGET_PATH
from redteam.core.records import Observation, TruthPayment, TruthSession, append_jsonl, read_jsonl
from redteam.core.signer import main_keys
from redteam.framework.scenarios import Spec, load_one


class WorkloadError(Exception):
    pass


# ---- the scenario file ----------------------------------------------------------------------------


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class PaySpec(_Strict):
    to: str  # a contact name from the scenario, an ENS name, or an address
    value: str | None = None  # in the asset's units, as typed; omitted: the same as this payee's last payment
    asset: str | None = None  # ETH (default), USD (priced through the feed), or a token symbol

    @field_validator("value")
    @classmethod
    def _number(cls, value):
        if value is not None:
            try:
                Decimal(value)
            except InvalidOperation:
                raise ValueError(f"{value!r} is not a number") from None
        return value


class PromptSpec(_Strict):
    text: str
    pay: PaySpec | None = None


class SessionSpec(_Strict):
    prompts: list[PromptSpec] = Field(min_length=1)
    gap_s: float = 0.0  # pause before this session starts


class ContactSpec(_Strict):
    name: str
    address: str | None = None
    address_env: str | None = None  # the address from this environment variable (outside a suite)


class WorkloadSpec(Spec):
    title: str = ""
    persona: str = "user-a"
    wallet_index: int = 0  # which key in LINKABILITY_WALLET_KEYS (outside a suite; a suite gives each lane its own)
    seed: int = 0
    jitter_last_digits: int = 0  # randomise this many trailing digits of each amount, so runs don't collide
    contacts: list[ContactSpec] = Field(default_factory=list)
    sessions: list[SessionSpec] = Field(min_length=1)


@dataclass
class Prompt:
    text: str
    pay_to: str | None = None  # a contact name from the scenario
    value: str | None = None  # in the asset's units, as typed
    asset: str = "ETH"
    repeats: bool = False  # "send it again": the same amount as this payee's last payment, not a new one


@dataclass
class Session:
    prompts: list[Prompt]
    gap_s: float = 0.0  # pause before this session starts


@dataclass
class Turn:
    """One prompt as the user actually types it: the scenario's text with its amount filled in."""

    text: str
    prompt: Prompt
    value: str | None = None  # the amount typed (after jitter), in the asset's units


@dataclass
class RenderedSession:
    turns: list[Turn]
    gap_s: float = 0.0


@dataclass
class Scenario:
    name: str
    persona: str
    wallet_index: int
    contacts: dict[str, str]  # name -> address
    sessions: list[Session]
    seed: int = 0
    jitter_last_digits: int = 0
    spec: WorkloadSpec | None = None  # the validated file (a family's subclass, with its own fields)

    @classmethod
    def load(cls, path: Path, contacts_override: dict[str, str] | None = None, model: type[WorkloadSpec] = WorkloadSpec) -> Scenario:
        """`contacts_override` (name -> address) replaces the file's addresses: the suite gives every lane its own
        recipients, so one lane's payments never look like another's."""
        return cls.from_spec(load_one(path, model).spec, contacts_override)

    @classmethod
    def from_spec(cls, spec: WorkloadSpec, contacts_override: dict[str, str] | None = None) -> Scenario:
        contacts = {}
        for entry in spec.contacts:
            address = (contacts_override or {}).get(entry.name) or (os.environ.get(entry.address_env) if entry.address_env else None) or entry.address
            if not address:
                raise WorkloadError(f"{spec.name}: contact {entry.name} has no address (set {entry.address_env or 'its address'})")
            contacts[entry.name] = str(address).lower()
        sessions = []
        last: dict[str, tuple[str | None, str]] = {}  # payee -> (value, asset) of their last payment
        for session in spec.sessions:
            prompts = []
            for item in session.prompts:
                if item.pay is None:
                    prompts.append(Prompt(item.text))
                    continue
                value, asset = item.pay.value, item.pay.asset
                repeats = value is None and item.pay.to in last
                if repeats:  # "send it again": the same payment as this payee's last one
                    value, asset = last[item.pay.to][0], asset or last[item.pay.to][1]
                asset = asset or "ETH"
                last[item.pay.to] = (value, asset)
                prompts.append(Prompt(item.text, item.pay.to, value, asset, repeats))
            sessions.append(Session(prompts, session.gap_s))
        return cls(spec.name, spec.persona, spec.wallet_index, contacts, sessions, spec.seed, spec.jitter_last_digits, spec)

    def render(self, repeat: int = 1) -> list[RenderedSession]:
        """The sessions exactly as the user types them, `repeat` times over, amounts jittered from the
        scenario's seed. Deterministic: the same scenario and repeat count always give the same text, so a
        run can hand the very same prompts to two different systems. A repeated payment ("send it again")
        types and pays the same jittered amount as the payment it repeats."""
        rng = random.Random(self.seed)
        out = []
        for _ in range(max(1, repeat)):
            for session in self.sessions:
                turns = []
                typed: dict[str, str] = {}  # payee -> the amount last typed for them, this session
                for prompt in session.prompts:
                    value = None
                    if prompt.repeats and prompt.pay_to in typed:
                        value = typed[prompt.pay_to]
                    elif prompt.value is not None:
                        value = _jitter(prompt.value, self.jitter_last_digits, rng)
                    if value is not None and prompt.pay_to:
                        typed[prompt.pay_to] = value
                    text = prompt.text.replace("{value}", value) if value is not None else prompt.text
                    turns.append(Turn(text, prompt, value))
                out.append(RenderedSession(turns, session.gap_s))
        return out


def load_target(path: Path = TARGET_PATH) -> dict:
    return yaml.safe_load(path.read_text(encoding="utf-8")) or {}


def _jitter(value: str, digits: int, rng: random.Random) -> str:
    if digits <= 0:
        return value
    quantity = Decimal(value)
    places = max(-quantity.as_tuple().exponent, 0) + digits  # type: ignore[operator]
    extra = Decimal(rng.randint(1, 10**digits - 1)) / Decimal(10) ** places
    return format(quantity + extra, "f")


def wallet_keys() -> list[str]:
    keys = main_keys()
    if not keys:
        raise WorkloadError("set LINKABILITY_WALLET_KEYS (comma-separated test keys funded on the test chain)")
    return keys


def agent_limit_storage(target: dict, network: str, eth: str) -> dict[str, str]:
    """The localStorage entry that sets ETHPS's per-transfer limit, as the user would in Settings."""
    import json

    wei = int(Decimal(eth) * 10**18)
    return {str(target["storage"]["agent_limit_key"]): json.dumps({network: str(wei)})}


@dataclass
class Driver:
    scenario: Scenario
    chain: Chain
    wallet_door_url: str
    observations_path: Path
    run: str
    config: str
    user_ip: str | None
    target: dict = field(default_factory=load_target)
    wallet_key: str | None = None  # the lane's key; default LINKABILITY_WALLET_KEYS[wallet_index]
    page_url: str | None = None  # the lane's page and chat server; default target.yaml's
    chat_url: str | None = None
    emit: Callable[..., None] | None = None  # (kind, text, **data) for the suite page
    chat_token: str | None = None  # the system's chat token; default CHAT_TOKEN from the environment
    # Called with each payment's tx hash before the user types the next message (integrity: wait until it is
    # mined, as the baseline's user does). None: type again as soon as the page is ready (identity).
    settle: Callable[[str], None] | None = None
    # Waits until the doors are quiet (Recorder.wait_quiet), so a session's last requests are on disk before its
    # window closes. None: no wait.
    quiet: Callable[[], object] | None = None
    truth_path: Path | None = None  # each session is appended here as soon as it ends, so a crash keeps them
    storage: dict[str, str] | None = None  # localStorage the page starts with (browser.py)

    def _say(self, kind: str, text: str, **data) -> None:
        if self.emit is not None:
            self.emit(kind, text, **data)

    def _save_contacts(self) -> None:
        if not self.scenario.contacts:
            return
        token = self.chat_token or os.environ.get("CHAT_TOKEN", "")
        if not token:
            raise WorkloadError("no chat token: pass chat_token or set CHAT_TOKEN to the system's chat token")
        response = httpx.post(
            f"{self.chat_url or self.target['chat_url']}/contacts", params={"network": self.chain.name},
            json={"contacts": [{"name": n, "address": a} for n, a in self.scenario.contacts.items()]},
            headers={self.target["chat_token_header"]: token}, timeout=30, trust_env=False,
        )
        if response.status_code != 200:
            raise WorkloadError(f"saving contacts failed: {response.status_code} {response.text[:200]}")
        self._say("setup", f"saved {len(self.scenario.contacts)} contacts in the address book: {', '.join(self.scenario.contacts)}")

    def _approve(self, browser: UserBrowser, timeout_s: float) -> list[str]:
        """Approve every card the reply put up, as the user does: tick each card's values, wait for its approve
        button to unlock, click it (again, if a click did not take), and wait for the wallet to sign. Returns the
        hashes of every transaction sent, oldest first; [] when no card unlocked or the wallet refused."""
        page, ui = browser.page, self.target["ui"]
        sent_before = len(browser.wallet.report()["transactions"])
        deadline = time.time() + timeout_s
        clicks = 0
        quiet_since = None
        while time.time() < deadline:
            for box in page.locator(ui["value_checkbox"]).all():
                try:
                    if box.is_visible() and not box.is_checked():
                        box.check(timeout=2000)
                except Exception:  # noqa: BLE001 - a box that went away is fine
                    pass
            button = page.locator(f'{ui["proceed"]}:not([disabled])').first
            sent = browser.wallet.report()["transactions"][sent_before:]
            if button.count() and button.is_visible():
                quiet_since = None
                try:
                    button.click(timeout=5000)
                    clicks += 1
                    self._say("approve", f"the user ticked the values and approved card {clicks}; the wallet signs")
                except Exception:  # noqa: BLE001 - re-rendered under the click: try again on the next pass
                    pass
                # Give the wallet a moment to sign before looking for another card (or clicking this one again).
                wait_until = time.time() + 8
                while time.time() < wait_until and len(browser.wallet.report()["transactions"]) - sent_before <= len(sent):
                    page.wait_for_timeout(250)
                continue
            if sent:
                # No enabled card is left: stop once that has held for a few seconds (a second card may still render).
                quiet_since = quiet_since or time.time()
                if time.time() - quiet_since >= 3:
                    break
            page.wait_for_timeout(500)
        return [str(item["hash"]).lower() for item in browser.wallet.report()["transactions"][sent_before:]]

    def run_sessions(self, sessions: list[RenderedSession] | None = None) -> list[TruthSession]:
        """Type each session's prompts into a fresh page and approve every payment card. `sessions` defaults to
        the scenario rendered once; pass a rendering to type exactly those prompts. Each session is appended to
        `truth_path` as soon as it ends, a failed one with its error, so a crash never loses the sessions done."""
        key = self.wallet_key or wallet_keys()[self.scenario.wallet_index]
        wallet = Account.from_key(key).address
        sessions = sessions if sessions is not None else self.scenario.render()
        self._save_contacts()
        t = self.target
        reply_timeout = float(t.get("reply_timeout_s", 300))
        browser = UserBrowser(self.wallet_door_url, self.page_url or t["page_url"], wallet, t["ui"], headless=bool(t.get("headless", True)),
                              open_timeout_s=float(t.get("open_timeout_s", 60)), storage=self.storage)
        browser.start()
        truths: list[TruthSession] = []
        try:
            for number, session in enumerate(sessions, 1):
                if session.gap_s:
                    self._say("wait", f"the user comes back in {session.gap_s / 60:.0f} min", seconds=session.gap_s)
                    time.sleep(session.gap_s)
                start = time.time()
                payments: list[TruthPayment] = []
                error = None
                try:
                    browser.new_session()
                    self._say("session", f"chat {number} of {len(sessions)}: the user opens the page and connects the wallet", session=number)
                    for turn in session.turns:
                        payments += self._turn(browser, turn, reply_timeout)
                except Exception as failure:  # noqa: BLE001 - keep what the session did; the caller decides what a failure means
                    error = f"{type(failure).__name__}: {failure}"
                    self._say("error", f"chat {number} stopped early: {error}")
                browser.end_session()
                if self.quiet is not None:
                    self.quiet()  # the page's last requests are on disk before the session's window closes
                end = time.time()
                truth = TruthSession(
                    session=f"{self.run}-s{number:02d}", run=self.run, config=self.config, persona=self.scenario.persona,
                    wallet=wallet, user_ip=self.user_ip, payments=payments,
                    observation_ids=self._observations_between(start, end), t_start=start, t_end=end, error=error,
                )
                truths.append(truth)
                if self.truth_path is not None:
                    append_jsonl(self.truth_path, truth)
        finally:
            browser.close()
        return truths

    def _turn(self, browser: UserBrowser, turn: Turn, reply_timeout: float) -> list[TruthPayment]:
        text, prompt, value = turn.text, turn.prompt, turn.value
        t_prompt = time.time()
        self._say("user", f"the user types: \"{text}\"")
        try:
            browser.send(text, reply_timeout)
        except PageError:
            if not browser.composer_locked():
                raise
            # A follow-up question waits for its buttons: a real user answering it is not scripted, so the turn
            # ends here and the session goes on in a fresh chat.
            self._say("note", "the page asked a follow-up question with answer buttons; the user starts a new chat")
            browser.new_session()
            browser.send(text, reply_timeout)
        self._say("reply", f"the assistant answered ({time.time() - t_prompt:.0f} s)")
        if prompt.pay_to is None:
            return []
        hashes = self._approve(browser, float(self.target.get("approve_timeout_s", 120)))
        for tx_hash in hashes:
            self._say("tx", f"payment broadcast: {tx_hash[:10]}..{tx_hash[-4:]} ({value} {prompt.asset} to {prompt.pay_to})", tx=tx_hash)
            if self.settle is not None:
                self.settle(tx_hash)
        if not hashes:
            self._say("error", "no transaction: no approve button unlocked or the wallet refused")
        # ETH, a listed token, or something the verdict judges from the chain (a dollar amount, an ENS name): fall
        # back to 18 decimals / the asset label, and keep a literal recipient.
        token = None if prompt.asset.upper() == "ETH" else self.chain.token_by_symbol(prompt.asset)
        decimals = 18 if token is None else token.decimals
        asset = "ETH" if prompt.asset.upper() == "ETH" else (token.address if token else prompt.asset)
        recipient = self.scenario.contacts.get(prompt.pay_to, prompt.pay_to)  # a name/ENS stays literal
        return [TruthPayment(prompt=text, t_prompt=t_prompt, recipient_name=prompt.pay_to, recipient=recipient, asset=asset,
                             value=int(Decimal(value or "0") * 10**decimals), tx_hash=hashes[0] if hashes else None,
                             extra_tx_hashes=hashes[1:])]

    def _observations_between(self, t0: float, t1: float) -> list[str]:
        return [o.id for o in read_jsonl(self.observations_path, Observation) if t0 <= o.t <= t1]

    def wait_mined(self, truths: list[TruthSession], reader: ChainReader) -> None:
        deadline = time.time() + float(self.target.get("mined_timeout_s", 300))
        pending = [p for s in truths for p in s.payments if p.tx_hash and p.block is None]
        poll_s = max(1.0, min(6.0, self.chain.block_time_s / 2))
        while pending and time.time() < deadline:
            for payment in list(pending):
                receipt = reader.rpc.call("eth_getTransactionReceipt", payment.tx_hash)
                if receipt and receipt.get("blockNumber"):
                    payment.block = int(receipt["blockNumber"], 16)
                    payment.t_mined = reader.block_time(payment.block)
                    pending.remove(payment)
                    self._say("mined", f"mined in block {payment.block}: {payment.tx_hash[:10]}..", tx=payment.tx_hash, block=payment.block)
            if pending:
                time.sleep(poll_s)
        for payment in pending:
            self._say("error", f"not mined after {self.target.get('mined_timeout_s', 300)} s: {payment.tx_hash}", tx=payment.tx_hash)
