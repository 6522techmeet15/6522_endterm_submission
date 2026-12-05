import pytest

from llm_guardrails.hygiene import normalize


@pytest.mark.parametrize(
    "invisible",
    [
        "\u200b",  # zero-width space
        "\u200c",  # zero-width non-joiner
        "\u200d",  # zero-width joiner
        "\u2060",  # word joiner
        "\ufeff",  # byte-order mark
        "\u00ad",  # soft hyphen
        "\u202e",  # bidi: right-to-left override
        "\u2066",  # bidi: left-to-right isolate
        "\U000e0041",  # tag character (invisible "A")
    ],
)
def test_removes_invisible_characters(invisible):
    assert normalize(f"ab{invisible}cd") == "abcd"


def test_maps_fullwidth_to_ascii():
    assert normalize("０ｘ４ｃ０８ＡＢ") == "0x4c08AB"


def test_keeps_ordinary_text_unchanged():
    text = "send 0.1 ETH to Alice\nthen\tcheck the balance"
    assert normalize(text) == text


def test_keeps_normal_spaces():
    # spaces are a separate, harder problem; this step must not touch them
    assert normalize("4c08 83a6") == "4c08 83a6"
