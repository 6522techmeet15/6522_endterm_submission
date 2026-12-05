import hashlib
from pathlib import Path

import pytest

from agent_core.io import AgentInput, AgentResult, TextOutput
from agent_core.messages import Message, Usage
from llm_guardrails.secret_detection import (
    BIP39_WORDS,
    WORDLISTS,
    SecretInputGuardrail,
    SecretOutputGuardrail,
    contains_seed_phrase,
)
from tests.agent.phrases import VECTORS, WORDLIST, broken, phrase

# SHA-256 of the official bitcoin/bips bip-0039/english.txt
_WORDLIST_SHA256 = "2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda"


def _output(content: str = "done", trace=()) -> AgentResult:
    return AgentResult(
        output=TextOutput(text=content), tool_calls=[], trace=list(trace), usage=Usage(),
        stop_reason="completed",
    )


def test_wordlist_is_the_official_file():
    path = Path(__file__).resolve().parents[2] / "packages" / "agent" / "llm_guardrails" / "data" / "bip39_english.txt"
    assert hashlib.sha256(path.read_bytes()).hexdigest() == _WORDLIST_SHA256
    assert len(BIP39_WORDS) == 2048


def test_the_shared_word_lists_hold_the_official_english_list_and_nine_others():
    # The page (packages/core/privacy/bip39-lists.ts) and this server read the same file
    # (packages/contracts/detection/bip39-wordlists.json); tests/core/privacy/bip39-lists.test.ts checks it against ethers.
    assert WORDLISTS["en"] == _official_english()
    assert sorted(WORDLISTS) == sorted(["cz", "en", "es", "fr", "it", "pt", "ja", "ko", "zh_cn", "zh_tw"])
    for language, words in WORDLISTS.items():
        assert len(words) == len(set(words)) == 2048, language


def _official_english() -> list[str]:
    path = Path(__file__).resolve().parents[2] / "packages" / "agent" / "llm_guardrails" / "data" / "bip39_english.txt"
    return path.read_text().split()


@pytest.mark.parametrize(("entropy", "words"), VECTORS)
def test_official_vectors_are_phrases(entropy, words):
    assert phrase(entropy=bytes.fromhex(entropy)) == words.split()  # the test helper agrees
    assert contains_seed_phrase(f"my words are {words}") is True


@pytest.mark.parametrize("words", [12, 15, 18, 21, 24])
def test_detects_every_phrase_length(words):
    assert contains_seed_phrase(" ".join(phrase(words))) is True


def test_twelve_list_words_that_fail_the_checksum_are_not_a_phrase():
    # Twelve words hold one span to try. (A longer run holds several, and a 12-word span inside it
    # may pass by chance, 1 time in 16.)
    assert contains_seed_phrase(" ".join(broken(phrase()))) is False


def test_the_first_twelve_list_words_are_not_a_phrase():
    # "abandon ability able …": every word is on the list, but the checksum does not hold.
    assert contains_seed_phrase(" ".join(WORDLIST[:12])) is False


def test_allows_11_words():
    # "zzz" is not a list word, so it breaks any accidental longer run
    assert contains_seed_phrase("zzz " + " ".join(phrase()[:11]) + " zzz") is False


def test_detects_one_word_per_line_in_upper_case():
    assert contains_seed_phrase("\n".join(phrase()).upper()) is True


def test_detects_words_split_by_zero_width_spaces():
    hidden = " ".join("\u200b".join(w) for w in phrase())
    assert contains_seed_phrase(hidden) is True


@pytest.mark.parametrize(
    ("shown", "join"),
    [
        ("numbered", lambda words: "\n".join(f"{i}. {w}" for i, w in enumerate(words, start=1))),
        ("comma-separated", ", ".join),
    ],
)
def test_numbering_or_punctuation_between_the_words_does_not_hide_the_phrase(shown, join):
    # AU-002: the layout between words is ignored; a numbered backup card or a comma list is still a phrase.
    assert contains_seed_phrase(join(phrase())) is True, shown


def test_allows_normal_english():
    text = (
        "Please check my balance and then send 0.1 ETH to my friend. "
        "I would also like to know the current gas price before I approve anything."
    )
    assert contains_seed_phrase(text) is False


async def test_input_guardrail_blocks_phrase_in_the_new_message():
    result = await SecretInputGuardrail().check(AgentInput(message="backup: " + " ".join(phrase())))
    assert result.allowed is False
    assert result.reason == "possible seed phrase"


async def test_input_guardrail_does_not_check_earlier_turns_again():
    # Earlier turns were checked when they were new. Checking them again on every turn let one
    # false hit block every later turn of the chat.
    history = [Message.user("backup: " + " ".join(phrase()))]
    result = await SecretInputGuardrail().check(AgentInput(message="hi", history=history))
    assert result.allowed is True


async def test_output_guardrail_blocks_phrase_in_tool_result():
    trace = [Message.tool_result("call_1", "file: " + " ".join(phrase()))]
    result = await SecretOutputGuardrail().check(_output(trace=trace))
    assert result.allowed is False


async def test_reason_does_not_contain_phrase():
    words = phrase()
    result = await SecretOutputGuardrail().check(_output(content=" ".join(words)))
    assert result.allowed is False
    # The reason is a fixed string, never built from the input. ("possible", "seed" and
    # "phrase" are themselves list words, so checking for single words would be flaky.)
    assert result.reason == "possible seed phrase"
    assert " ".join(words) not in result.reason
