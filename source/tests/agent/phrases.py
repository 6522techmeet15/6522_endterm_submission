"""BIP-39 phrases for the secret-detection tests.

`phrase()` makes one at run time from random entropy, so it is no wallet anyone holds. Its checksum
is written here, apart from llm_guardrails.secret_detection, and the official test vectors below
(public, from the BIP itself) check both.
"""

import hashlib
import secrets

from llm_guardrails.secret_detection import BIP39_WORDS

# The official list is in alphabetical order: a word's place in it is the 11 bits it stands for.
WORDLIST = sorted(BIP39_WORDS)

# Official test vectors (bitcoin/bips bip-0039, Trezor's vectors.json): entropy, then its phrase.
VECTORS = [
    (
        "00000000000000000000000000000000",
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
    ),
    (
        "7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f",
        "legal winner thank year wave sausage worth useful legal winner thank yellow",
    ),
    (
        "9e885d952ad362caeb4efe34a8e91bd2",
        "ozone drill grab fiber curtain grace pudding thank cruise elder eight picnic",
    ),
    (
        "6610b25967cdcca9d59875f5cb50b0ea75433311869e930b",
        (
            "gravity machine north sort system female filter attitude volume fold club stay "
            "feature office ecology stable narrow fog"
        ),
    ),
    (
        "68a79eaca2324873eacc50cb9c6eca8cc68ea5d936f98787c60c7ebc74e6ce7c",
        (
            "hamster diagram private dutch cause delay private meat slide toddler razor book "
            "happy fancy gospel tennis maple dilemma loan word shrug inflict delay length"
        ),
    ),
]


def phrase(words: int = 12, entropy: bytes | None = None) -> list[str]:
    """A valid phrase of 12, 15, 18, 21 or 24 words, from random entropy unless it is given."""
    if entropy is None:
        entropy = secrets.token_bytes(words * 4 // 3)
    checksum_bits = len(entropy) // 4
    bits = int.from_bytes(entropy, "big") << checksum_bits
    bits |= hashlib.sha256(entropy).digest()[0] >> (8 - checksum_bits)
    count = (len(entropy) * 8 + checksum_bits) // 11
    return [WORDLIST[(bits >> 11 * (count - 1 - i)) & 0x7FF] for i in range(count)]


def broken(words: list[str]) -> list[str]:
    """The phrase with one checksum bit flipped in its last word, so the checksum fails."""
    return [*words[:-1], WORDLIST[WORDLIST.index(words[-1]) ^ 1]]
