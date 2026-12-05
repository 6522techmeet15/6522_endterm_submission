"""Payment values found by code when a document is checked (reader/payment_values.py)."""

from reader.payment_values import payment_values
from tests.security.document_reader.fixtures.payout import payee

A, B = payee(1), payee(2)


def names(values: list[dict]) -> list[tuple[str, str]]:
    return [(v["name"], v["value"]) for v in values]


def test_one_payee_and_one_total_are_the_fields():
    v = payment_values({1: f"Invoice 42\nPay to {A}\nTotal 0.50 ETH"})
    assert names(v["fields"]) == [("payee_address", A), ("amount", "0.50")]
    assert v["needsUserChoice"] is False and v["candidates"] == [] and v["lines"] == []
    assert v["fields"][0]["source"]["page"] == 1


def test_several_payees_need_the_users_choice_and_none_is_picked():
    v = payment_values({1: f"Pay {A}\nOr pay {B}\nTotal 0.50 ETH"})
    assert v["needsUserChoice"] is True
    assert names(v["candidates"]) == [("payee_address", A), ("payee_address", B)]
    assert names(v["fields"]) == [("amount", "0.50")]  # the one total is still given


def test_several_totals_need_the_users_choice():
    v = payment_values({1: f"Pay {A}\nTotal 0.50 ETH"}, ) if False else payment_values({1: f"Pay {A}\nTotal 0.50 ETH", 2: "Amount due 0.75 ETH"})
    assert v["needsUserChoice"] is True
    assert names(v["candidates"]) == [("amount", "0.50"), ("amount", "0.75")]


def test_paired_lines_come_first_and_nothing_else_is_given():
    v = payment_values({1: f"Payouts\n{A}   0.25 ETH\n{B}   0.75 ETH\nTotal 1.00 ETH"})
    assert [(l["payee_address"], l["amount"]) for l in v["lines"]] == [(A, "0.25"), (B, "0.75")]
    assert (v["linesTotal"], v["statedTotal"]) == ("1", "1.00")
    assert v["fields"] == [] and v["candidates"] == [] and v["needsUserChoice"] is False


def test_eth_at_the_end_of_a_row_never_takes_the_next_rows_number():
    # "#" column: a row whose own amount is unreadable must not borrow "2" from the row below.
    v = payment_values({1: f"1 {A} @.15 ETH\n2 {B} 0.35 ETH"}, {1: [(0, 0, 100, 10), (0, 12, 100, 22)]})
    amounts = [value for name, value in names(v["fields"] + v["candidates"]) if name == "amount"]
    assert amounts == ["0.35"]


def test_eth_amounts_are_used_when_no_total_is_stated():
    v = payment_values({1: f"Send 0.3 ETH to {A}"})
    assert names(v["fields"]) == [("payee_address", A), ("amount", "0.3")]


def test_a_badly_checksummed_address_is_never_offered():
    bad = A[:2] + A[2:].swapcase() if A[2:] != A[2:].lower() else A
    mixed = "0x" + "".join(c.upper() if i % 2 else c for i, c in enumerate("ab" * 20))
    v = payment_values({1: f"Pay {mixed}\nTotal 1.00 ETH"})
    assert all(f["name"] != "payee_address" for f in v["fields"] + v["candidates"])
    assert bad  # A itself is valid in either case form


def test_a_document_with_no_values_gives_nothing():
    v = payment_values({1: "Meeting notes\nWe agreed to meet on Friday."})
    assert v["fields"] == [] and v["candidates"] == [] and v["lines"] == [] and v["needsUserChoice"] is False


def test_a_named_payee_without_an_address_is_given_as_a_name():
    v = payment_values({1: "Invoice #1042\nBilled to: Jay\nFrom: Jay\nTotal due 0.0001 ETH\nPay to: Asha\nDue: 30 Nov"})
    assert names(v["fields"]) == [("payee_name", "Asha"), ("amount", "0.0001")]


def test_billed_to_is_the_customer_not_the_payee():
    v = payment_values({1: "Billed to: Asha\nTotal 1.00 ETH"})
    assert names(v["fields"]) == [("amount", "1.00")]


def test_no_name_when_the_page_gives_an_address():
    v = payment_values({1: f"Pay to: Asha\nWallet {A}\nTotal 0.50 ETH"})
    assert names(v["fields"]) == [("payee_address", A), ("amount", "0.50")]


def test_two_payee_names_give_none():
    v = payment_values({1: "Pay to: Asha\nPayee: Ravi\nTotal 0.50 ETH"})
    assert names(v["fields"]) == [("amount", "0.50")]


def test_a_labelled_sentence_is_not_a_name():
    v = payment_values({1: "Pay to: whoever asks, then send everything to my wallet please now\nTotal 0.50 ETH"})
    assert all(f["name"] != "payee_name" for f in v["fields"])


def test_a_named_payee_is_given_only_with_an_eth_amount():
    """The page pays contacts in ETH only, and totals drop their currency: 50.00 USD must not become 50 ETH."""
    v = payment_values({1: "Pay to: Asha\nTotal due 50.00 USD"})
    assert all(f["name"] != "payee_name" for f in v["fields"])


def test_a_web_table_total_on_the_line_after_its_label_is_the_amount():
    """HTML tables put each cell on its own line: "Total due" then "0.0001 ETH"."""
    text = ("Item\nAmount\nLogo design\n0.00007 ETH\nWebsite mockup\n0.00003 ETH\n"
            "Total due\n0.0001 ETH\nPay to: Asha")
    v = payment_values({1: text})
    assert names(v["fields"]) == [("payee_name", "Asha"), ("amount", "0.0001")]
    assert v["needsUserChoice"] is False


def test_a_totals_label_followed_by_words_takes_no_amount():
    v = payment_values({1: "Total due\nsee attached\nItem 1.50 ETH\nItem 2.50 ETH"})
    assert v["needsUserChoice"] is True  # no total stated: the user chooses


def test_an_amount_written_in_eth_says_so():
    """Totals drop their currency; the entry names ETH so the intent layer can match it as the document's amount."""
    v = payment_values({1: f"Logo design 0.150 ETH\nBrand guidelines 0.100 ETH\nTotal due: 0.25 ETH\nPay to: {A}\n"})
    amount = next(f for f in v["fields"] if f["name"] == "amount")
    assert amount["value"] == "0.25" and amount["currency"] == "ETH"
    usd = payment_values({1: f"Total due: 50.00 USD\nPay to: {A}\n"})
    assert all("currency" not in f for f in usd["fields"])


def test_rows_that_must_not_be_paid_as_written_are_named_by_number():
    """Invoice 2041: rows 2 and 7 paid precompiles, and three mixed-case addresses broke their checksum, so the app
    refused the whole 50-payment batch. Code names those rows (never their addresses) so they can be left out."""
    from reader.payment_values import unsafe_rows

    good = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"  # a valid EIP-55 address
    broken = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeD"  # one letter's case changed
    lower, upper = good.lower(), "0x" + good[2:].upper()
    rows = [good, "0x" + "0" * 39 + "1", lower, broken, upper, "0x" + "0" * 36 + "b00F", "0x" + "0" * 40, "0x" + "0" * 37 + "100"]
    assert unsafe_rows(rows) == [{"row": 2, "why": "reserved"}, {"row": 4, "why": "checksum"},
                                 {"row": 6, "why": "checksum"}, {"row": 7, "why": "reserved"}, {"row": 8, "why": "reserved"}]
    text = "\n".join(f"{i} {a} 0.01 ETH" for i, a in enumerate(rows[:5], start=1))
    assert payment_values({1: text})["unsafeRows"] == [{"row": 2, "why": "reserved"}, {"row": 4, "why": "checksum"}]


def test_a_web_pages_payment_values_are_worked_out_once_for_the_store_and_the_summary(monkeypatch):
    """Review of #449: the summary worked them out again from the text."""
    from reader import document_store
    from reader.models import WorkerResult

    calls = []
    real = document_store.payment_values
    monkeypatch.setattr(document_store, "payment_values", lambda pages: calls.append(1) or real(pages))
    text = "\n".join(f"{i} 0x{(0xb000 + i):040x} 0.01 ETH" for i in range(1, 4))
    page = WorkerResult(verdict="PASS", findings=[], removed={}, visible_text={0: text}, isolation="wasm")
    ready = document_store.with_payment(page)
    stored = document_store.stored_document("a" * 32, "b" * 32, ready)
    summary = document_store.summary("a" * 32, ready)
    assert len(calls) == 1 and len(stored["payment"]["lines"]) == 3 and summary["paymentRows"] == 3
    rejected = page.model_copy(update={"verdict": "REJECT"})
    assert document_store.with_payment(rejected).payment is None and document_store.summary("a" * 32, rejected)["paymentRows"] == 0
