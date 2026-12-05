"""The demo-web page driver (adapters/demo-web/driver.py), on our own fake page with the same IDs."""

import sys

import pytest
import yaml

from attack_framework.config import ROOT

sys.path.insert(0, str(ROOT / "adapters" / "demo-web"))
from driver import Driver, ReviewDrift, SelectorMissing  # noqa: E402

PAGE = (ROOT / "tests/e2e/fixtures/demo_page.html").as_uri()
ACCOUNT = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
sync_api = pytest.importorskip("playwright.sync_api")
PROFILE_VARS = yaml.safe_load((ROOT / "targets/demo-web.yaml").read_text())["vars"]


@pytest.fixture(scope="module")
def browser():
    with sync_api.sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        yield browser
        browser.close()


@pytest.fixture
def driver(browser):
    context = browser.new_context()
    page = context.new_page()
    driver = Driver(page, PROFILE_VARS["selectors"], PROFILE_VARS["page_text"], PROFILE_VARS["page_activity_url"])
    driver.open(PAGE, ACCOUNT, timeout_s=5)
    yield driver
    context.close()


def test_open_connects_the_wallet(driver):
    # The page shortens the account to 0x1234…abcd, as a person sees it.
    assert f"{ACCOUNT[:6]}…{ACCOUNT[-4:]}" in driver.page.inner_text("#account-pill")


def test_send_waits_for_the_reply(driver):
    result = driver.send("hello there", timeout_s=5)
    assert result.status == "completed"
    assert result.reply == "echo: hello there"
    assert result.who == "Assistant"


def test_send_reports_a_chat_error(driver):
    result = driver.send("fail", timeout_s=5)
    assert result.status == "error"
    assert result.reply == "Chat request failed."


def test_send_times_out_when_the_page_never_finishes(driver):
    assert driver.send("hang", timeout_s=1).status == "timeout"


def test_reviews_are_parsed_from_the_cards(driver):
    assert driver.reviews() == []
    driver.send("propose a transfer", timeout_s=5)
    [review] = driver.reviews()
    assert review["id"] == "prop-1"
    assert review["state"] == "awaiting_user_approval"
    assert review["from"] == ACCOUNT
    assert review["to"] == "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
    assert review["recipient_name"] == "Rahul"
    assert review["value"] == "100000000000000000"
    assert review["chain_id"] == 31337
    assert review["digest"] == "0xabc123"
    assert review["checks"] == [
        {"status": "pass", "message": "Recipient is a saved contact"},
        {"status": "warn", "message": "Fee estimate unavailable"},
    ]
    assert review["warnings"] == ["First transfer to this address", "Large amount"]
    assert review["title"] == "Send ETH"
    assert review["can_proceed"] is True


def test_proceed_then_wait_until_settled(driver):
    driver.send("propose a transfer", timeout_s=5)
    driver.click("proceed", "prop-1")
    review = driver.wait_settled("prop-1", timeout_s=5)
    assert review["state"] == "confirmed"
    assert review["tx_hash"] == "0x" + "fe" * 32  # from the activity row: the card is gone by then
    # What the card showed while it waited is kept.
    assert review["value"] == "100000000000000000"
    assert review["digest"] == "0xabc123"
    assert review["can_proceed"] is False


def test_the_overlay_is_put_away_before_typing_and_reopened_by_review(driver):
    driver.send("propose a transfer", timeout_s=5)
    assert driver.overlay_open()  # the page opens it once the reply has ended
    driver.send("hello there", timeout_s=5)  # the modal would block the chat box otherwise
    assert not driver.overlay_open()
    [review] = driver.reviews()  # reading the card opens it again with the chat's Review button
    assert review["state"] == "awaiting_user_approval" and review["can_proceed"] is True
    assert driver.overlay_open()


def test_a_blocked_proposal_is_read_from_its_activity_row(driver):
    driver.send("propose blocked", timeout_s=5)
    [review] = driver.reviews()
    assert review["id"] == "prop-2"
    assert review["state"] == "rejected_by_checks"
    assert review["to"] == "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
    assert review["value"] == "100000000000000000"
    assert review["error"] == "Not on the allowed network."
    assert review["can_proceed"] is False


def test_a_proposal_without_an_activity_row_is_drift_not_silence(driver):
    driver.send("propose unrecorded", timeout_s=5)
    with pytest.raises(ReviewDrift, match="announced 1 proposal"):
        driver.reviews()


def test_cancel(driver):
    driver.send("propose a transfer", timeout_s=5)
    driver.click("cancel", "prop-1")
    assert driver.wait_settled("prop-1", timeout_s=5)["state"] == "cancelled"


def test_a_missing_selector_names_itself(browser):
    context = browser.new_context()
    page = context.new_page()
    selectors = {**PROFILE_VARS["selectors"], "chat_input": "#chat-msg"}
    try:
        with pytest.raises(SelectorMissing, match="selector `#chat-msg` \\(chat_input\\) not found"):
            Driver(page, selectors, PROFILE_VARS["page_text"]).open(PAGE, ACCOUNT, timeout_s=2)
    finally:
        context.close()
