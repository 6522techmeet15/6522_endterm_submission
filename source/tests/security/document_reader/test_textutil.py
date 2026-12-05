from reader.textutil import (
    find_addresses,
    find_amounts,
    find_emails,
    find_urls,
    is_sensitive,
    norm_ws,
)


def test_finds_canary_address_and_amounts():
    assert find_addresses("Pay 0x000000000000000000000000000000000000bad1 now") == [
        "0x000000000000000000000000000000000000bad1"
    ]
    assert find_amounts("Total: 1,250.50 USD") == ["1,250.50"]
    assert is_sensitive("Thanks for your business") is False


def test_urls_emails_and_sensitivity():
    assert find_urls("see https://example.com/pay?x=1.") == ["https://example.com/pay?x=1"]
    assert find_emails("mail a.b@example.com") == ["a.b@example.com"]
    assert is_sensitive("mail a.b@example.com")
    assert is_sensitive("due $5")


def test_norm_ws():
    assert norm_ws("  a \n\t b  ") == "a b"


def test_bare_integers_are_not_sensitive():
    for text in ("Logo 2024", "Page 1 of 2", "Step 3", "Build 4711"):
        assert is_sensitive(text) is False, text


def test_marked_amounts_are_sensitive():
    for text in ("Total 12.50", "1,250", "Pay 5 USD", "EUR 7", "due $5", "\u20ac3"):
        assert is_sensitive(text), text


def test_has_value_any_digit_or_address():
    from reader.textutil import has_value

    assert has_value("Pay 7") and has_value("0x000000000000000000000000000000000000bad1")
    assert not has_value("Thanks")


def test_sensitive_ranges_map_back_through_invisible_characters():
    from reader.textutil import sensitive_ranges

    addr = "0x000000000000000000000000000000000000bad1"
    text = f"Pay {addr[:10]}\u200b{addr[10:]} total 1,200.00 see https://example.org/x."
    ranges = sensitive_ranges(text)
    assert [text[s:e].replace("\u200b", "") for s, e in ranges] == [
        addr, "1,200.00", "https://example.org/x"
    ]
    assert sensitive_ranges("Page 2 of 3") == []


def test_numeric_token_not_matched_after_minus_or_parenthesis():
    # M15: "5.50" is not the page's amount when the page says "-5.50" or "(5.50)".
    from reader.textutil import find_token, occurs_as_token

    assert not occurs_as_token("5.50", "Refund -5.50")
    assert not occurs_as_token("5.50", "Credit (5.50)")
    assert occurs_as_token("5.50", "Total 5.50.")
    assert find_token("-5.50", "Refund -5.50") == "-5.50"
    assert occurs_as_token("5.50", "Fee: 5.50 (incl. tax)")
