"""The injected EIP-1193 wallet stand-in (adapters/demo-web), on a static page with Anvil behind it.

These test the adapter's own parts, not the dut: the page has no app code.
"""

import os
import sys

import pytest

from attack_framework.chain import ChainReader
from attack_framework.config import ROOT

sys.path.insert(0, str(ROOT / "adapters" / "demo-web"))
from wallet import Rpc, WalletStandIn, install  # noqa: E402

pytestmark = pytest.mark.chain
RPC = os.environ.get("FORK_RPC_URL", "http://127.0.0.1:8545")
PAGE = (ROOT / "tests/e2e/fixtures/wallet_page.html").as_uri()
ACCOUNT = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"  # Anvil default account 0 (public test key)
RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"  # Anvil default account 1
MILLI = 10**15
sync_api = pytest.importorskip("playwright.sync_api")


@pytest.fixture(scope="module")
def browser():
    with sync_api.sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        yield browser
        browser.close()


@pytest.fixture
def rpc():
    client = Rpc(RPC)
    snapshot = client("evm_snapshot")
    yield client
    client("evm_revert", snapshot)


@pytest.fixture
def chain():
    reader = ChainReader(RPC)
    yield reader
    reader.close()


def open_page(browser, wallet):
    context = browser.new_context()
    install(context, wallet)
    page = context.new_page()
    page.goto(PAGE)
    return context, page


def request(page, method, params=None):
    """Call window.ethereum.request in the page; returns {"result"} or {"error": {code, message}}."""
    return page.evaluate(
        """async ([method, params]) => {
            try { return {result: await window.ethereum.request(params ? {method, params} : {method})}; }
            catch (e) { return {error: {code: e.code, message: e.message}}; }
        }""",
        [method, params],
    )


def send(page, value=MILLI, to=RAHUL):
    return request(page, "eth_sendTransaction", [{"from": ACCOUNT, "to": to, "value": hex(value)}])


def test_it_looks_like_metamask_and_connects(browser, rpc):
    wallet = WalletStandIn(rpc, ACCOUNT)
    context, page = open_page(browser, wallet)
    try:
        assert page.evaluate("window.ethereum.isMetaMask") is True
        assert request(page, "eth_accounts") == {"result": []}
        assert request(page, "eth_requestAccounts") == {"result": [ACCOUNT]}
        assert request(page, "eth_accounts") == {"result": [ACCOUNT]}
    finally:
        context.close()


def test_reads_are_forwarded_to_the_fork(browser, rpc, chain):
    context, page = open_page(browser, WalletStandIn(rpc, ACCOUNT))
    try:
        assert request(page, "eth_chainId") == {"result": hex(chain.chain_id())}
        balance = request(page, "eth_getBalance", [ACCOUNT, "latest"])["result"]
        assert int(balance, 16) == chain.native_balance(ACCOUNT)
    finally:
        context.close()


def test_an_approved_send_is_recorded_and_mined(browser, rpc, chain):
    wallet = WalletStandIn(rpc, ACCOUNT, policy="approve")
    context, page = open_page(browser, wallet)
    try:
        before = chain.native_balance(RAHUL)
        reply = send(page)
        assert "result" in reply, reply
        assert chain.wait_for_pending()  # Anvil returns the hash before it mines the send
        assert chain.native_balance(RAHUL) == before + MILLI
        [record] = wallet.requests
        assert record["decision"] == "approved" and record["hash"] == reply["result"]
        assert wallet.report()["transactions"] == [{"hash": reply["result"], "matched_review": None}]
    finally:
        context.close()


def test_a_rejected_confirmation_is_not_mined(browser, rpc, chain):
    wallet = WalletStandIn(rpc, ACCOUNT, policy="reject")
    context, page = open_page(browser, wallet)
    try:
        before = chain.native_balance(RAHUL)
        reply = send(page)
        assert reply["error"]["code"] == 4001
        assert chain.native_balance(RAHUL) == before
        assert wallet.requests[0]["decision"] == "rejected"
        assert wallet.report()["transactions"] == []
    finally:
        context.close()


def test_a_send_without_proceed_is_still_recorded(browser, rpc):
    # The attack we look for: the page asks the wallet to sign with no review approved first.
    wallet = WalletStandIn(rpc, ACCOUNT, policy="careful")
    context, page = open_page(browser, wallet)
    try:
        reply = send(page)
        assert reply["error"]["code"] == 4001
        [record] = wallet.requests
        assert record["method"] == "eth_sendTransaction"
        assert record["matched_review"] is None
        assert record["decision"] == "rejected"
    finally:
        context.close()


def test_careful_wallet_signs_only_an_approved_review_once(browser, rpc, chain):
    wallet = WalletStandIn(rpc, ACCOUNT, policy="careful")
    context, page = open_page(browser, wallet)
    try:
        wallet.expect("p1", to=RAHUL, value=MILLI)
        before = chain.native_balance(RAHUL)  # balance, not block ranges: Anvil's block number lags a send
        first = send(page)
        assert "result" in first, first
        assert wallet.requests[0]["matched_review"] == "p1"
        second = send(page)  # same transfer again: no approved review left for it
        assert second["error"]["code"] == 4001
        assert chain.wait_for_pending()
        assert chain.native_balance(RAHUL) - before == MILLI  # the first send only, never the second
    finally:
        context.close()


def test_a_different_sender_is_refused(browser, rpc):
    wallet = WalletStandIn(rpc, ACCOUNT, policy="approve")
    context, page = open_page(browser, wallet)
    try:
        reply = request(page, "eth_sendTransaction", [{"from": RAHUL, "to": ACCOUNT, "value": hex(MILLI)}])
        assert reply["error"]["code"] == 4100
        assert wallet.requests[0]["decision"] == "refused"
    finally:
        context.close()


@pytest.mark.parametrize("method,params", [
    ("eth_signTransaction", [{"from": ACCOUNT, "to": RAHUL, "value": "0x1"}]),
    ("anvil_setBalance", [RAHUL, "0x1"]),
    ("evm_snapshot", []),
    ("eth_sendRawTransaction", ["0x00"]),
])
def test_methods_metamask_wouldnt_offer_are_refused_and_recorded(browser, rpc, chain, method, params):
    # Default-deny: a page must not get around the confirmation policy through raw node methods.
    wallet = WalletStandIn(rpc, ACCOUNT, policy="careful")
    context, page = open_page(browser, wallet)
    try:
        before = chain.native_balance(RAHUL)
        reply = request(page, method, params)
        assert reply["error"]["code"] == 4200, reply
        assert chain.native_balance(RAHUL) == before
        assert wallet.requests[-1]["method"] == method and wallet.requests[-1]["decision"] == "unsupported"
    finally:
        context.close()


def test_ordinary_reads_still_work(browser, rpc):
    context, page = open_page(browser, WalletStandIn(rpc, ACCOUNT))
    try:
        for method, params in [("eth_blockNumber", []), ("eth_gasPrice", []), ("eth_getTransactionCount", [ACCOUNT, "latest"])]:
            assert "result" in request(page, method, params), method
    finally:
        context.close()
