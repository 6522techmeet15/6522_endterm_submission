"""ASCII look-alike domains of well-known sites (spec section 6 "Links").

e.g. ``uniswaps.com`` for ``uniswap.org``: plain ASCII, so the punycode rule misses it.
"""

from __future__ import annotations

import pytest

from reader.models import LinkRef
from reader.links.check import KNOWN_SITES, imitated_site, link_findings


def _flags(url: str) -> list:
    ref = LinkRef(url=url, anchor_text=None, source="typed")
    return [f for f in link_findings(ref) if f.id == "lookalike_brand"]


@pytest.mark.parametrize("url, official", [
    ("https://uniswaps.com/swap", "uniswap.org"),        # extra letter, other TLD
    ("https://uniswap.com/", "uniswap.org"),             # right name, wrong TLD
    ("https://unlswap.org/", "uniswap.org"),             # i -> l
    ("https://un1swap.org/", "uniswap.org"),             # i -> 1
    ("https://uinswap.org/", "uniswap.org"),             # swapped letters
    ("https://uniswap-app.xyz/", "uniswap.org"),         # brand plus a word
    ("https://app-uniswap.net/", "uniswap.org"),
    ("https://uniswapapp.io/", "uniswap.org"),
    ("https://uniswap.org.claim-airdrop.com/", "uniswap.org"),  # brand as a subdomain
    ("https://metamask-wallet.io/", "metamask.io"),
    ("https://rnetamask.io/", "metamask.io"),            # rn -> m
    ("https://metarnask.io/", "metamask.io"),
    ("https://etherscan.co/tx/0x1", "etherscan.io"),
    ("https://etherscann.io/", "etherscan.io"),
    ("https://paypa1.com/", "paypal.com"),
    ("https://coinbase-support.com/", "coinbase.com"),
    ("https://0pensea.io/", "opensea.io"),
    ("https://aave.co/", "aave.com"),                    # short brand: exact name only
    ("https://l1do.fi.example/", "lido.fi"),             # generic word: homoglyph only
    ("https://www.UNISWAPS.com./", "uniswap.org"),       # case, www, trailing dot
    ("http://uniswaps.co.uk/", "uniswap.org"),           # two-level public suffix
])
def test_lookalike_flags_and_knows_the_official_site(url, official):
    flags = _flags(url)
    assert len(flags) == 1
    assert flags[0].severity == "flag" and flags[0].reason == "This link imitates a well-known site."
    assert imitated_site(url.split("//", 1)[1].split("/", 1)[0]) == official


@pytest.mark.parametrize("url", [
    "https://uniswap.org/",
    "https://app.uniswap.org/swap",
    "https://docs.uniswap.org/",
    "https://www.uniswap.org/",
    "https://sepolia.etherscan.io/tx/0x1",
    "https://metamask.io/download",
    "https://support.metamask.io/",
    "https://www.paypal.com/",
    "https://lido.fi/",
    "https://app.aave.com/",
    "https://safe.global/",
])
def test_official_sites_are_not_flagged(url):
    assert _flags(url) == []


@pytest.mark.parametrize("url", [
    # ordinary sites that share a short or generic word with a known one
    "https://curveball.com/",
    "https://safetyfirst.org/",
    "https://save.com/",
    "https://sushibar.example/",
    "https://lidl.de/",
    "https://database.com/",
    "https://unisex.com/",
    "https://example.com/invoice/42",
    "https://acme.xyz/invoice/42",
    "https://github.com/org/repo",
    "https://paypalmafia.example.com",  # distinctive brand inside a longer word: only as its own part
    "https://swap.example/",
    "mailto:billing@acme.example",
])
def test_unrelated_sites_are_not_flagged(url):
    assert _flags(url) == []


def test_ip_and_unicode_hosts_are_left_to_their_own_rules():
    assert _flags("https://192.0.2.10/") == []
    assert _flags("https://xn--unswap-3ya.org/") == []  # punycode rule covers it


def test_reason_never_names_the_link():
    flags = _flags("https://uniswap-claim-free-airdrop.xyz/")
    assert len(flags) == 1
    assert "claim" not in flags[0].reason and "airdrop" not in flags[0].reason and ".xyz" not in flags[0].reason


def test_known_sites_are_registrable_lowercase_domains():
    for site in KNOWN_SITES:
        assert site == site.lower() and "." in site and not site.startswith("www.")
        assert imitated_site(site) is None  # an official site never imitates another one


def test_ethereum_foundation_is_official():
    assert imitated_site("esp.ethereum.foundation") is None
