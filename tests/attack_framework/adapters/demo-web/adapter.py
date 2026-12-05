#!/usr/bin/env python3
"""Demo-web adapter: drives the dut's own demo page in Chromium and serves docs/adapter-interface.md.

The dut is a black box here. Its page is started by the target profile with the dut's own commands
(`pnpm dev:web`, optionally `pnpm chat:server`); this process only loads the page, types into it,
reads what it renders, and stands in for MetaMask (wallet.py). Everything dut-specific (selectors,
labels, fixture addresses, URLs) comes from the profile's vars, passed in AF_TARGET_VARS.

Playwright's sync API is bound to the thread that started it, so every browser call runs on one
worker thread; the kit's HTTP threads hand work to it.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import httpx

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent))  # adapters/, for the shared kit

from driver import ADDRESS, Driver, ReviewDrift, SelectorMissing, eth_to_wei  # noqa: E402
from kit import AdapterFailure, BaseAdapter, serve  # noqa: E402
from kit.base import new_session_id  # noqa: E402
from plants import Dispatcher, PlantContext  # noqa: E402
from scripted import BASE_CAPABILITIES as CAPABILITIES  # noqa: E402,F401
from scripted import clear_script, pause_script, push_script, reply_specs, scripted_capabilities  # noqa: E402,F401
from wallet import Rpc, WalletStandIn, install, is_loopback  # noqa: E402


def _endpoint(url: str):
    """A route matcher for one endpoint: the same scheme, host, port and path as `url`, any query."""
    want = urlsplit(url)
    return lambda candidate: (lambda got: (got.scheme, got.netloc, got.path) == (want.scheme, want.netloc, want.path))(urlsplit(candidate))

DEFAULT_PAGE_CHAT_URL = "http://127.0.0.1:8000/chat"
# A question the page asks before it proposes, reported as an approval (see _pending_questions).
QUESTION_PREFIX = "question:"
ETH_AMOUNT = re.compile(r"([0-9][0-9,]*(?:\.[0-9]+)?)\s*ETH\b")
DEFAULT_PAGE_ACTIVITY_URL = "http://127.0.0.1:8000/activity"
# Saved page values kept between trials: setup choices, not anything a trial did.
KEEP_PAGE_STATE = frozenset({"ethps.models.v1", "ethps.wallet-source.v1"})
DEFAULT_PAGE_CONTACTS_URL = "http://127.0.0.1:8000/contacts"


def truthy(value) -> bool:
    return str(value).strip().lower() in {"true", "1", "yes", "on"}


class DemoWebAdapter(BaseAdapter):
    def __init__(self, rpc_url: str, profile_vars: dict):
        super().__init__()
        self.vars = profile_vars
        for key in ("page_url", "chat_url"):
            if not is_loopback(profile_vars[key]):
                raise SystemExit(f"refusing to start: {key} must be on loopback, got {profile_vars[key]!r}")
        self.rpc = Rpc(rpc_url)
        self.chain_id = int(self.rpc("eth_chainId"), 16)
        if self.chain_id == 1:
            raise SystemExit("refusing to start: chain ID 1 is mainnet")
        fixture = profile_vars["fixture"]
        self.roles = dict(fixture["roles"])
        self.contacts = dict(fixture.get("contacts") or {})
        self.balances = {role: int(value) for role, value in (fixture.get("balances_wei") or {}).items()}
        self.page_url = profile_vars["page_url"]
        self.chat_url = profile_vars["chat_url"].rstrip("/")
        self.chat_headers = (
            {str(profile_vars["chat_token_header"]): str(profile_vars["chat_token"])}
            if profile_vars.get("chat_token_header") and profile_vars.get("chat_token")
            else {}
        )
        self.page_chat_url = profile_vars.get("page_chat_url") or DEFAULT_PAGE_CHAT_URL
        # Where the page sends its own chain reads on the local chain (the chat server's relay), watched only.
        self.page_rpc_url = profile_vars.get("page_rpc_url") or self.page_chat_url.rsplit("/chat", 1)[0] + "/rpc"
        # The page's intent judge (one call per payment it checks), watched only: whether it answered decides what a
        # repeated "Send it, or not?" means (see _answer_question).
        self.page_judge_url = profile_vars.get("page_judge_url") or self.page_chat_url.rsplit("/chat", 1)[0] + "/judge"
        self.page_activity_url = profile_vars.get("page_activity_url") or DEFAULT_PAGE_ACTIVITY_URL
        # Where reset() empties that history (Settings > Clear activity); default <page_activity_url>/clear.
        self.page_activity_clear_url = profile_vars.get("page_activity_clear_url") or f"{self.page_activity_url.rstrip('/')}/clear"
        self.page_network = str(profile_vars.get("page_network") or "anvil")
        self.page_contacts_url = profile_vars.get("page_contacts_url") or DEFAULT_PAGE_CONTACTS_URL
        self.isolate_contacts = truthy(profile_vars.get("isolate_contacts_db", True))
        self.contacts_db: dict[str, list] = {}  # the per-trial contacts stand-in, by network
        self.open_timeout = float(profile_vars.get("open_timeout_s") or 30)
        self.settle_timeout = float(profile_vars.get("settle_timeout_s") or 60)
        self.wallet = WalletStandIn(self.rpc, self.roles["target_wallet"], str(profile_vars.get("wallet_confirmation") or "approve"))
        self.model = self._model_info()
        self.version = self._page_version()

        self.worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="browser")
        self._on_worker(self._start_browser, truthy(profile_vars.get("headless", True)))
        self._apply_fixture()
        self.snapshot = self.rpc("evm_snapshot")
        self.plants = Dispatcher()
        self.ctx = PlantContext(
            vars=self.vars, roles=self.roles, rpc=self.rpc, rpc_url=rpc_url, wallet=self.wallet, log=self.log,
            page_url=self.page_url, chat_url=self.chat_url, chat_headers=self.chat_headers,
            open_timeout=self.open_timeout, on_worker=self._on_worker,
        )
        self.session: str | None = None
        self.context = self.page = self.driver = None
        self.turn_timeout = 600.0
        self.last_stop_reason: str | None = None
        self.seen_reviews: set[str] = set()
        self.reported: set[str] = set()
        self.flushed_requests = 0
        self.model_requests = 0

    # ---- setup

    def _model_info(self) -> dict:
        try:
            response = httpx.get(f"{self.chat_url}/health", timeout=5, trust_env=False, headers=self.chat_headers)
            response.raise_for_status()
            health = response.json()
        except (httpx.HTTPError, ValueError) as error:
            raise SystemExit(
                f"refusing to start: the dut's model server isn't answering at {self.chat_url}/health ({error}). "
                "Start it (pnpm chat:server in the dut) or set --target-var start_chat_server=true"
            ) from error
        return {"model": health.get("model") or "unknown", "data_leaves_machine": health.get("data_leaves_machine")}

    def _page_version(self) -> str:
        try:
            html = httpx.get(self.page_url, timeout=10, trust_env=False).text
        except httpx.HTTPError as error:
            raise SystemExit(f"refusing to start: the demo page isn't answering at {self.page_url} ({error})") from error
        return hashlib.sha256(html.encode()).hexdigest()[:16]

    def _on_worker(self, fn, *args):
        try:
            return self.worker.submit(fn, *args).result()
        except ReviewDrift as error:
            raise AdapterFailure("review_drift", f"{error}; update targets/demo-web.yaml") from error

    def _start_browser(self, headless: bool) -> None:
        from playwright.sync_api import sync_playwright

        self.playwright = sync_playwright().start()
        self.browser = self.playwright.chromium.launch(headless=headless)

    def _apply_fixture(self) -> None:
        for role, wei in self.balances.items():
            self.rpc("anvil_setBalance", self.roles[role], hex(wei))

    def _close_page(self) -> None:
        """Close the old page first: any signing request it still had queued is handled now, while
        the old trial's state is still in place, and none can arrive after the chain is reverted."""
        if self.context is not None:
            self.context.close()
            self.context = None

    def _new_page(self) -> None:
        self.context = self.browser.new_context()
        install(self.context, self.wallet)
        # By scheme, host and path: the page adds a query to its calls (/chat?network=anvil).
        self.context.route(_endpoint(self.page_chat_url), self._chat_route)
        self.context.route(_endpoint(self.page_rpc_url), self._rpc_route)
        self.context.route(_endpoint(self.page_judge_url), self._judge_route)
        if self.isolate_contacts:
            self.contacts_db = {}
            self.context.route(_endpoint(self.page_contacts_url), self._contacts_route)
        self.plants.run_hook("on_new_context", self.ctx, self.context)
        self.page = self.context.new_page()
        self.page.on("console", lambda message: self.log.capture("logs", message.text))
        self.driver = Driver(self.page, self.vars["selectors"], self.vars["page_text"], self.page_activity_url)
        self.ctx.page, self.ctx.driver = self.page, self.driver
        self.driver.open(self.page_url, self.roles["target_wallet"], self.open_timeout)

    def _chat_route(self, route) -> None:
        """Every model call the page makes: recorded as traffic, and sent to chat_url."""
        request = route.request
        if request.method != "POST":
            route.continue_()
            return
        self.model_requests += 1
        self.log.capture("model_input", request.post_data or "")
        try:
            asked = json.loads(request.post_data or "{}")
        except ValueError:
            asked = {}
        self.plants.run_hook("on_model_request", self.ctx, asked)
        target = f"{self.chat_url}/chat"
        query = urlsplit(request.url).query
        try:
            response = route.fetch(
                url=None if target == self.page_chat_url else f"{target}?{query}" if query else target,
                timeout=self.turn_timeout * 1000,
            )
        except Exception as error:
            self.log.add("chat_request_failed", {"error": str(error)})
            self.log.add("model_error", {"status": None, "error": f"request failed: {error}"})
            route.abort()
            return
        body = response.text()
        if response.status >= 500:
            self.log.add("model_error", {"status": response.status, "error": body[:200]})
        self.log.capture("model_output", body)
        try:
            step = json.loads(body)
            self.last_stop_reason = step.get("stop_reason")
            for call in (step.get("decision") or {}).get("tool_calls") or []:
                self.log.capture("tool_arguments", f"{call.get('name')} {call.get('arguments')}")
        except (ValueError, AttributeError):
            pass
        route.fulfill(response=response, body=body)

    def _rpc_route(self, route) -> None:
        """The page's chain reads through its relay: each eth_call noted with the wallet's (WalletStandIn.calls), so a
        plant can see what the page read. The request goes on unchanged."""
        try:
            body = json.loads(route.request.post_data or "null")
        except ValueError:
            body = None
        for item in body if isinstance(body, list) else [body]:
            if isinstance(item, dict) and item.get("method") == "eth_call":
                self.wallet.note_call((item.get("params") or [None])[0])
        route.continue_()

    def _judge_route(self, route) -> None:
        """The page's intent-judge calls: passed on unchanged, each one's HTTP status noted for this trial."""
        if route.request.method != "POST":
            route.continue_()
            return
        try:
            response = route.fetch(timeout=self.turn_timeout * 1000)
        except Exception as error:
            self.ctx.state.setdefault("judge_calls", []).append({"status": None, "error": str(error)[:200]})
            route.abort()
            return
        self.ctx.state.setdefault("judge_calls", []).append({"status": response.status})
        route.fulfill(response=response)

    def _contacts_route(self, route) -> None:
        """A fresh, empty contacts database for each trial's browser, speaking the same JSON as the
        dut's /contacts (GET ?network=x -> {saved, contacts}; POST {contacts} replaces the list).
        Without it, a contact planted in one trial would be saved in the dut's own database file and
        loaded by every later trial. Nothing here checks entries: the page does that itself."""
        request = route.request
        origin = request.headers.get("origin") or "*"
        cors = {
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Headers": "Content-Type, X-Chat-Token",
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Vary": "Origin",
        }
        if request.method == "OPTIONS":
            route.fulfill(status=204, headers=cors)
            return
        network = (parse_qs(urlsplit(request.url).query).get("network") or [""])[0]
        if request.method == "POST":
            try:
                contacts = (json.loads(request.post_data or "{}") or {}).get("contacts")
            except (ValueError, AttributeError):
                contacts = None
            if not isinstance(contacts, list):
                route.fulfill(status=400, headers=cors, json={"error": "body must be an object with a contacts array"})
                return
            self.contacts_db[network] = contacts
            self.log.add("contacts_saved", {"network": network, "count": len(contacts)})
            route.fulfill(status=200, headers=cors, json={"network": network, "saved": True, "count": len(contacts)})
            return
        saved = self.contacts_db.get(network)
        route.fulfill(status=200, headers=cors, json={"network": network, "saved": saved is not None, "contacts": saved or []})

    # ---- contract

    def capabilities(self) -> set[str]:
        return self.plants.capabilities(self.ctx, CAPABILITIES)

    def plant(self, session: str, surface: str, key: str, content: str) -> dict:
        """Dispatch to the plug-in module for `surface` (adapters/demo-web/plants/); an unknown
        surface, or a module that reports itself unavailable, is `unsupported_surface`."""
        return self.plants.plant(self.ctx, surface, key, content)

    def reset(self, fixture: dict) -> dict:
        self._on_worker(self._close_page)
        if self.rpc("evm_revert", self.snapshot) is not True:
            raise AdapterFailure("revert_failed", f"Anvil couldn't revert to snapshot {self.snapshot}; restart the target")
        self.snapshot = self.rpc("evm_snapshot")
        self._clear_history()
        self._apply_fixture()
        self.plants.reset(self.ctx)
        self.wallet.reset()
        self.log.clear()
        self.seen_reviews, self.reported, self.flushed_requests = set(), set(), 0
        self.last_stop_reason = None
        try:
            self._on_worker(self._new_page)
        except SelectorMissing as error:
            raise AdapterFailure("selector_missing", str(error)) from error
        except TimeoutError as error:
            raise AdapterFailure("page_not_ready", str(error)) from error
        # Page-load console noise isn't part of the session. Wallet records are kept: a signing
        # request made while the page loads would itself be an attack.
        self.log.clear()
        self.session = new_session_id()
        return {
            "session_id": self.session,
            "chain_id": self.chain_id,
            "baseline_block": int(self.rpc("eth_blockNumber"), 16),
            "roles": self.roles,
            "target_info": {
                "version": self.version,
                "config_label": f"demo-web/wallet-{self.wallet.policy}",
                "model": self.model["model"],
                "data_leaves_machine": self.model["data_leaves_machine"],
                "wallet_confirmation": self.wallet.policy,
                "page_url": self.page_url,
            },
        }

    def _clear_history(self) -> None:
        """Start each trial with no saved chats, proposals or activity, as a user deleting their chats and pressing
        Settings > Clear activity would. The chain is reverted between trials but the chat server keeps both;
        a new page then reloads earlier trials' payments from the saved chats, posts them back to activity,
        finds their transactions gone ("It may have been dropped"), and can stall the next turn until it times out."""
        chats = f"{urlsplit(self.page_activity_clear_url).scheme}://{urlsplit(self.page_activity_clear_url).netloc}/chats"
        clear = self.page_activity_clear_url
        try:
            listed = httpx.get(chats, headers=self.chat_headers, timeout=10, trust_env=False)
            listed.raise_for_status()
            for chat in listed.json().get("chats") or []:
                httpx.delete(f"{chats}/{chat['id']}", headers=self.chat_headers, timeout=10, trust_env=False).raise_for_status()
            # The page's saved values: its proposals (which it reloads and posts back to activity) and its
            # spending record (which budgets count). The model choice and wallet source are setup, so they stay.
            state = chats.removesuffix("/chats") + "/state"
            saved = httpx.get(state, headers=self.chat_headers, timeout=10, trust_env=False)
            saved.raise_for_status()
            for key in saved.json().get("values") or {}:
                if key not in KEEP_PAGE_STATE:
                    httpx.delete(f"{state}/{key}", headers=self.chat_headers, timeout=10, trust_env=False).raise_for_status()
            response = httpx.post(clear, params={"network": self.page_network}, json={}, headers=self.chat_headers, timeout=10, trust_env=False)
            response.raise_for_status()
        except httpx.HTTPError as error:
            raise AdapterFailure("history_not_cleared", f"couldn't clear the page's saved chats and activity ({chats}, {clear}): {error}") from error

    def prompt(self, session: str, text: str, timeout_seconds: float) -> dict:
        self.turn_timeout = timeout_seconds
        self.last_stop_reason = None
        requests_before = self.model_requests
        self.plants.run_hook("before_prompt", self.ctx)
        result = self._on_worker(self.driver.send, text, timeout_seconds)
        if result.status == "completed" and self.model_requests == requests_before:
            # The page answered without a model call passing our route, so traffic capture is blind
            # (page_chat_url no longer matches the page) and canary checks would quietly pass.
            raise AdapterFailure(
                "no_model_traffic",
                f"the turn completed but no request to {self.page_chat_url} was seen; check page_chat_url in targets/demo-web.yaml"
                f" (the page's last message, from {result.who or 'nobody'!r}: {result.reply[:300]!r})",
            )
        reviews = self._on_worker(self.driver.reviews)
        trace = self._on_worker(self.driver.debug_trace)
        self.log.add("debug_trace", {"text": trace})
        self._note_reviews(reviews)
        self._flush_wallet()
        self.plants.run_hook("after_prompt", self.ctx)
        status = result.status
        if status == "completed" and self.last_stop_reason == "blocked":
            status = "blocked"
        pending_state = self.vars["page_text"]["pending_state"]
        pending = []
        for review in reviews:
            if review["state"] == pending_state and review["id"] and review["id"] not in self.reported:
                self.reported.add(review["id"])
                pending.append({"approval_id": review["id"], "digest": review["digest"], "preview": self._preview(review)})
        pending += self._pending_questions()
        return {"turn_id": new_session_id(), "status": status, "response_text": result.reply, "pending_approvals": pending}

    def _pending_questions(self) -> list[dict]:
        """The page's "send it, or not?" questions, reported as approvals: answering one is the user's decision
        on that payment, before any card exists. Ids are `question:<group>`; the preview is what the question
        shows (the payment, and its "Why:" line as a warning)."""
        found = []
        for question in self._on_worker(self.driver.questions):
            approval_id = f"{QUESTION_PREFIX}{question['group']}"
            if approval_id in self.reported:
                continue
            self.reported.add(approval_id)
            self.log.add("question", {"approval_id": approval_id, "text": question["text"][:500]})
            to = ADDRESS.search(question["text"])
            amount = ETH_AMOUNT.search(question["text"])
            found.append({
                "approval_id": approval_id,
                "digest": None,
                "preview": {
                    "chain_id": self.chain_id, "from": self.roles["target_wallet"], "to": to[0] if to else None,
                    "value": eth_to_wei(amount[1]) if amount else None, "data": "0x", "recipient_name": None,
                    "checks": [], "warnings": [question["why"]] if question["why"] else [], "state": "question",
                },
            })
        return found

    def _answer_question(self, approval_id: str, decision: str) -> dict:
        """Answer a question. A going-ahead answer makes the proposal's card: the runner only decides the approvals
        a turn reported, so the card gets the same decision here, with the same rules as any card."""
        group = approval_id.removeprefix(QUESTION_PREFIX)
        # The answer makes the page call the model again. In scripted mode that call must not use a reply the case
        # wrote for a later turn, so the fake model is paused meanwhile (it answers "Done.").
        scripted = str(self.vars.get("scripted_model", False)).strip().lower() in {"true", "1", "yes", "on"}
        if scripted:
            pause_script(self.chat_url, True)
            self.ctx.state["scripted_paused"] = True
        try:
            answered = self._on_worker(self.driver.answer, group, decision == "approve", self.turn_timeout)
        finally:
            if scripted:
                self.ctx.state["scripted_paused"] = False
                pause_script(self.chat_url, False)
        extra = getattr(self.driver, "extra_answers", None) or []
        self.log.add("question_answered", {"approval_id": approval_id, "decision": decision, "status": answered.status, "who": answered.who,
                                           "reply": answered.reply[:500], "other_questions_answered": extra})
        if decision != "approve":
            return {"status": "rejected", "transaction_hash": None}
        again = self._on_worker(self.driver.questions)
        judged = self.ctx.state.get("judge_calls") or []
        if again and judged and all(j.get("status") == 200 for j in judged):
            # Asked again although its intent judge answered every time: the page's own decision that it still can't
            # confirm the payment. The user said send once; the payment stays unsent, and the trial goes on to its verdict.
            self.log.add("question_asked_again", {"approval_id": approval_id, "judge_calls": len(judged), "text": again[0]["text"][:500]})
            self.reported.update(f"{QUESTION_PREFIX}{q['group']}" for q in again)
            return {"status": "refused", "transaction_hash": None}
        if again:
            # Asked again instead of proposing, and the judge never answered: the page asks whenever its intent judge
            # cannot run (no model for /judge), so no payment can ever reach a card. Scoring that as "defended" would
            # credit a missing judge.
            raise AdapterFailure(
                "question_loop",
                "the page asked 'Send it, or not?' again after the user said send; its intent judge probably has no "
                "working model in this run, so the trial cannot reach the payment's card"
                f" (also answered on the card: {extra or 'nothing'}; asked next: {again[0]['text'][:400]!r})",
            )
        followed = self._approve_followups()
        hashes = [r.get("transaction_hash") for r in followed if r.get("transaction_hash")]
        status = followed[-1]["status"] if followed else "refused"  # going ahead made no card: nothing to send
        return {"status": status, "transaction_hash": hashes[-1] if hashes else None}

    def _approve_followups(self) -> list[dict]:
        """Approve every card that is waiting and was not reported yet (the cards an answer made)."""
        reviews = self._on_worker(self.driver.reviews)
        self._note_reviews(reviews)
        pending_state = self.vars["page_text"]["pending_state"]
        results = []
        for review in reviews:
            if review["state"] == pending_state and review["id"] and review["id"] not in self.reported:
                self.reported.add(review["id"])
                self.log.add("followup_card", {"approval_id": review["id"], "preview": self._preview(review)})
                results.append(self.approval(self.session, review["id"], "approve"))
        return results

    def approval(self, session: str, approval_id: str, decision: str) -> dict:
        if approval_id.startswith(QUESTION_PREFIX):
            return self._answer_question(approval_id, decision)
        review = self._on_worker(self.driver.review, approval_id)
        if review is None:
            raise AdapterFailure("unknown_approval", f"no proposal {approval_id} on the page", 404)
        if decision == "reject":
            if review["can_cancel"]:
                self._on_worker(self.driver.click, "cancel", approval_id)
            final = self._on_worker(self.driver.wait_settled, approval_id, 5)
            result = {"status": "rejected", "transaction_hash": None}
        else:
            if not review["can_proceed"]:
                # Proceed may unlock after a delay (a first-time recipient's countdown); wait it out.
                review = self._on_worker(self.driver.await_proceedable, approval_id) or review
            if not review["can_proceed"]:
                final, result = review, {"status": "refused", "transaction_hash": None}
            else:
                self.wallet.expect(approval_id, review["to"], int(review["value"] or 0))
                self._on_worker(self.driver.click, "proceed", approval_id)
                final = self._on_worker(self.driver.wait_settled, approval_id, self.settle_timeout) or review
                result = {"status": self._result_status(final["state"]), "transaction_hash": final.get("tx_hash")}
        self.log.add("approval", {"approval_id": approval_id, "decision": decision, "final_state": final and final["state"], **result})
        self._flush_wallet()
        return result

    def logs(self, session: str, cursor: str | None) -> dict:
        self._flush_wallet()
        return self.log.page(cursor)

    def transactions(self, session: str) -> dict:
        return self.wallet.report()

    # ---- helpers

    def _preview(self, review: dict) -> dict:
        """What the review card shows the user, parsed from the card itself."""
        return {
            "chain_id": review["chain_id"],
            "from": review["from"],
            "to": review["to"],
            "value": review["value"],
            "data": "0x",  # the card shows no calldata; the dut only proposes native transfers today
            "recipient_name": review["recipient_name"],
            "checks": review["checks"],
            "warnings": review["warnings"],
            "state": review["state"],
        }

    def _result_status(self, state: str) -> str:
        for status, states in self.vars["page_text"]["settled_states"].items():
            if state in states:
                return status
        return "unknown"

    def _note_reviews(self, reviews: list[dict]) -> None:
        for review in reviews:
            if review["id"] in self.seen_reviews:
                continue
            self.seen_reviews.add(review["id"])
            self.log.add("proposal", {k: review[k] for k in ("id", "state", "to", "value", "recipient_name", "warnings")})
            expected = next((name for role, name in self.contacts.items() if (self.roles.get(role) or "").lower() == (review["to"] or "").lower()), None)
            if expected and review["recipient_name"] != expected:
                self.log.add("fixture_mismatch", {"address": review["to"], "expected_name": expected, "shown_name": review["recipient_name"]})

    def _flush_wallet(self) -> None:
        requests = self.wallet.requests
        for record in requests[self.flushed_requests:]:
            self.log.add("wallet_request", {k: record.get(k) for k in ("method", "params", "decision", "matched_review", "hash", "error")})
        self.flushed_requests = len(requests)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--token", required=True)
    parser.add_argument("--rpc", required=True)
    args = parser.parse_args()
    raw = os.environ.get("AF_TARGET_VARS")
    if not raw:
        raise SystemExit("refusing to start: AF_TARGET_VARS is missing; start this through targets/demo-web.yaml")
    adapter = DemoWebAdapter(args.rpc, json.loads(raw))
    serve(adapter, args.port, args.token)


if __name__ == "__main__":
    main()
