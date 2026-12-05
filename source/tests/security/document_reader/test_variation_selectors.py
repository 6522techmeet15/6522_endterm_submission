"""F6: Unicode variation selectors ("emoji smuggling") are category Mn, so the usual clean-up kept
them and no check counted them. A long run of them can carry a hidden message."""

from reader.checks.text import strip_invisible, unicode_findings


def ids(text: str) -> list[str]:
    return [f.id for f in unicode_findings(text, 1)]


def test_runs_and_supplementary_selectors_are_flagged_and_removed():
    smuggled = "Pay" + "️" * 5 + "\U000e0100" * 3 + " now"
    assert "variation_selectors" in ids(smuggled)
    assert strip_invisible(smuggled) == "Pay now"
    assert "variation_selectors" in ids("total\U000e0101 0.80 ETH")


def test_one_selector_after_an_emoji_is_ordinary_text():
    assert ids("Thanks ❤️ see you") == []
    assert strip_invisible("Thanks ❤️") == "Thanks ❤"
