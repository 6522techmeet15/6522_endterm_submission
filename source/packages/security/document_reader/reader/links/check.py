"""Link checks shared by documents, pictures, web pages and typed links. Links inside a document or page
are never opened; only the one URL a user types is (reader/web/link_job.py).

- ``link_findings``: what is wrong with one link (unsafe scheme, a hidden user name, a raw IP address, an
  internationalised or look-alike domain, a shortener, link text showing another site), each with its
  page;
- ``scam_findings``: the scam list count rule. Distinct listed sites in one document or page: up to
  ``SCAM_SITES_BLOCK_OVER`` warn, more block. A typed link that is itself listed, or redirects to a
  listed site, always blocks (``typed_scam_finding``).

Reasons are one short line and never quote the URL, its text or a site's name: the document controls them.
"""

from __future__ import annotations

import ipaddress
import re
from typing import Literal
from urllib.parse import urlsplit

from reader.limits import SCAM_SITES_BLOCK_OVER
from reader.links import scam_list
from reader.models import Finding, LinkRef
from reader.textutil import ETH_ADDRESS, scheme_of

BAD_SCHEMES = frozenset({"javascript", "data", "file", "vbscript"})

# Well-known URL shorteners: the real target is hidden behind them.
SHORTENERS = frozenset({
    "bit.ly", "bitly.com", "tinyurl.com", "t.co", "goo.gl", "ow.ly", "is.gd", "buff.ly",
    "rebrand.ly", "cutt.ly", "tiny.cc", "rb.gy", "shorturl.at", "s.id", "t.ly", "bl.ink",
    "v.gd", "lnkd.in", "trib.al", "soo.gd", "clck.ru", "qr.ae", "tr.im", "x.co", "u.to",
    "short.io", "shorte.st", "adf.ly",
})

# Every label decimal / 0x-hex / octal, as browsers accept for IPv4 ("2130706433").
_NUMERIC_HOST = re.compile(r"(?:0x[0-9a-f]*|\d+)(?:\.(?:0x[0-9a-f]*|\d+)){0,3}\.?")
_BARE_DOMAIN = re.compile(r"(?<![\w.@-])((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63})(?![\w-])", re.I)
_URL_IN_TEXT = re.compile(r"[a-z][a-z0-9+.-]*://[^\s<>\"']+", re.I)
# "invoice.pdf" in link text is a file name, not a website.
_FILE_EXTENSIONS = frozenset({"pdf", "doc", "docx", "xls", "xlsx", "csv", "txt", "htm", "html",
                              "php", "aspx", "jpg", "jpeg", "png", "gif", "zip"})

# ---- look-alike domains of well-known sites -----------------------------------
#
# Official sites a payment agent's user is likely to be phished for. How strictly a site's
# name is matched depends on how distinctive it is:
#   "distinctive": the name itself, a near miss (1 edit, 2 for 9+ letters, same first letter),
#                  the name as a hyphen part or subdomain, or name + a common bait word.
#   "name":        short names: only the exact name (after homoglyph folding) or a hyphen part.
#   "generic":     everyday words (curve, safe...): only a homoglyph spelling ("l1do").
# Official domains and their subdomains are never flagged. Extend this list freely.
KNOWN_SITES: dict[str, Literal["distinctive", "name", "generic"]] = {
    "uniswap.org": "distinctive",
    "uniswapfoundation.org": "distinctive",
    "metamask.io": "distinctive",
    "metamask.com": "distinctive",  # support.metamask.io redirects here
    "etherscan.io": "distinctive",
    "coinbase.com": "distinctive",
    "binance.com": "distinctive",
    "opensea.io": "distinctive",
    "paypal.com": "distinctive",
    "pancakeswap.finance": "distinctive",
    "walletconnect.com": "distinctive",
    "makerdao.com": "distinctive",
    "arbitrum.io": "distinctive",
    "ethereum.org": "distinctive",
    "ethereum.foundation": "distinctive",
    "trezor.io": "distinctive",
    "1inch.io": "distinctive",
    "aave.com": "name",
    "ledger.com": "name",
    "rabby.io": "name",
    "lido.fi": "generic",
    "curve.fi": "generic",
    "safe.global": "generic",
    "sushi.com": "generic",
    "rainbow.me": "generic",
    "compound.finance": "generic",
}

# Words phishing domains glue onto a brand ("uniswapapp", "metamaskwallet").
_BAIT_WORDS = (
    "app", "dapp", "wallet", "support", "help", "login", "signin", "secure", "verify",
    "claim", "airdrop", "reward", "rewards", "bonus", "gift", "free", "official", "connect",
    "auth", "web", "my", "get", "swap", "defi", "token", "update", "sync", "restore",
)
# Two-label public suffixes, so "uniswaps.co.uk" is read as the name "uniswaps".
_TWO_LEVEL_SUFFIXES = frozenset({
    "co.uk", "org.uk", "ac.uk", "gov.uk", "co.in", "org.in", "net.in", "co.jp", "com.au",
    "net.au", "org.au", "com.br", "co.nz", "com.cn", "com.sg", "co.za", "com.mx", "co.kr",
})
# Characters and pairs that look alike in common fonts, folded to one spelling.
_HOMOGLYPH_PAIRS = (("rn", "m"), ("vv", "w"))
_HOMOGLYPH_CHARS = str.maketrans({"0": "o", "1": "l", "i": "l", "3": "e", "5": "s", "|": "l"})


def _fold(name: str) -> str:
    """Lower-case, no hyphens, look-alike characters folded ("Un1-swap" -> "unlswap")."""
    name = name.lower().replace("-", "")
    for pair, single in _HOMOGLYPH_PAIRS:
        name = name.replace(pair, single)
    return name.translate(_HOMOGLYPH_CHARS)


def edit_distance(a: str, b: str, limit: int) -> int:
    """Damerau-Levenshtein (adjacent swaps count once); stops early above ``limit``."""
    if abs(len(a) - len(b)) > limit:
        return limit + 1
    prev2: list[int] = []
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i] + [0] * len(b)
        for j, cb in enumerate(b, 1):
            cur[j] = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb))
            if i > 1 and j > 1 and ca == b[j - 2] and a[i - 2] == cb:
                cur[j] = min(cur[j], prev2[j - 2] + 1)
        if min(cur) > limit:
            return limit + 1
        prev2, prev = prev, cur
    return prev[-1]


def _split_domain(host: str) -> tuple[list[str], str] | None:
    """(subdomain labels, registrable name) of ``host``; None without a name."""
    labels = loose_domain(host).split(".")
    suffix_len = 2 if len(labels) >= 3 and ".".join(labels[-2:]) in _TWO_LEVEL_SUFFIXES else 1
    if len(labels) <= suffix_len:
        return None
    return labels[: -suffix_len - 1], labels[-suffix_len - 1]


def _is_official(domain: str) -> bool:
    return any(domain == site or domain.endswith("." + site) for site in KNOWN_SITES)


def _imitates(subdomains: list[str], name: str, brand: str,
              kind: Literal["distinctive", "name", "generic"]) -> bool:
    folded_brand = _fold(brand)
    parts = [p for label in [*subdomains, name] for p in label.split("-") if p]
    if kind == "generic":
        # Only a homoglyph spelling of the word itself ("l1do"), never the plain word.
        return any(_fold(p) == folded_brand and p != brand for p in parts)
    if any(_fold(p) == folded_brand for p in parts):
        return True  # "uniswap.com", "aave.co", "coinbase-support", "uniswap.org.evil.com"
    if kind == "name":
        return False
    folded = _fold(name)
    limit = 2 if len(folded_brand) >= 9 else 1
    if folded[:1] == folded_brand[:1] and edit_distance(folded, folded_brand, limit) <= limit:
        return True  # "uniswaps", "uinswap", "etherscann"
    return any(folded in (folded_brand + _fold(w), _fold(w) + folded_brand) for w in _BAIT_WORDS)


def imitated_site(host: str) -> str | None:
    """The well-known official site ``host`` imitates, or None (also for official hosts)."""
    domain = loose_domain(host)
    if not domain.isascii() or _is_ip_host(domain) or _is_official(domain):
        return None
    split = _split_domain(domain)
    if split is None:
        return None
    subdomains, name = split
    for site, kind in KNOWN_SITES.items():
        brand = site.split(".", 1)[0]
        if _imitates(subdomains, name, brand, kind):
            return site
    return None



def loose_domain(host: str) -> str:
    """Lower-cased host without a trailing dot or a leading ``www.``."""
    host = host.lower().rstrip(".")
    return host[4:] if host.startswith("www.") else host


def _host(url: str) -> tuple[str, bool]:
    """(hostname, has_userinfo); hostname is '' when there is none or it cannot be parsed."""
    try:
        parts = urlsplit(url.strip())
        return parts.hostname or "", "@" in parts.netloc
    except ValueError:
        return "", False


def link_host(url: str) -> str:
    """The host a link goes to ('' when it has none)."""
    return _host(url)[0]


def _is_ip_host(host: str) -> bool:
    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        return _NUMERIC_HOST.fullmatch(host) is not None


def _anchor_domain(text: str) -> str | None:
    m = _URL_IN_TEXT.search(text)
    if m:
        host, _ = _host(m.group())
        return loose_domain(host) if host else None
    for m in _BARE_DOMAIN.finditer(text):
        if m.group(1).rsplit(".", 1)[1].lower() not in _FILE_EXTENSIONS:
            return loose_domain(m.group(1))
    return None


def _where(source: str, page: int | None) -> str:
    """How a reason names the link: a typed link, one on a web page, or one on a document's page."""
    if source == "typed":
        return "This link"
    if source == "web" or page is None:
        return "A link on the page"
    return f"A link on page {page + 1}"


def _finding(id_: str, severity: Literal["reject", "flag"], page: int | None, reason: str) -> Finding:
    return Finding(id=id_, severity=severity, page=page, reason=reason, step="links")


def link_findings(ref: LinkRef, page: int | None = None) -> list[Finding]:
    """What is wrong with one link (never the scam list: see ``scam_findings``). A link found on a web
    page is never followed and never reaches the assistant, so only signs of deception count for it
    (not plain http or a URL shortener)."""
    on_page = ref.source == "web"
    where = _where(ref.source, page)
    scheme = scheme_of(ref.url)
    if scheme in BAD_SCHEMES:
        # A web page's "javascript:;" menu buttons are never followed: no finding.
        return [] if on_page else [_finding("bad_scheme", "reject", page, f"{where} runs code or opens a file.")]
    findings: list[Finding] = []
    if ref.source == "pdf" and ETH_ADDRESS.search(ref.url):  # a document's link carrying a payment address
        findings.append(_finding("link_address", "flag", page, f"{where} carries a payment address."))
    host, userinfo = _host(ref.url)
    if not host:
        return findings
    if userinfo:
        findings.append(_finding("userinfo", "flag", page, f"{where} hides its real address."))
    if _is_ip_host(host):
        findings.append(_finding("ip_host", "flag", page, f"{where} goes to a raw IP address."))
    elif not host.isascii() or any(label.startswith("xn--") for label in host.split(".")):
        findings.append(_finding("lookalike_host", "flag", page, f"{where} may imitate another site."))
    elif imitated_site(host) is not None:
        findings.append(_finding("lookalike_brand", "flag", page, f"{where} imitates a well-known site."))
    domain = loose_domain(host)
    if domain in SHORTENERS and not on_page:
        findings.append(_finding("shortener", "flag", page, f"{where} hides where it goes."))
    if ref.anchor_text:
        shown = _anchor_domain(ref.anchor_text)
        if shown is not None and shown != domain:
            findings.append(_finding("anchor_mismatch", "flag", page, f"{where} goes to a different site than it shows."))
    return findings


def scam_findings(hosts_by_page: dict[str, set[int]], *, web: bool = False) -> list[Finding]:
    """The count rule over the distinct sites a document's or page's links go to (host -> pages), with
    the scam list in use: none listed -> nothing; 1 to SCAM_SITES_BLOCK_OVER -> one warning on the first
    page that has one; more -> one block."""
    sites = scam_list.current()
    listed = {h: pages for h, pages in hosts_by_page.items() if sites.listed(h)}
    if not listed:
        return []
    what = "This page" if web else "This document"
    if len(listed) > SCAM_SITES_BLOCK_OVER:
        return [_finding("known_scam", "reject", None, f"{what} links to many known scam sites.")]
    first = min(min(pages) for pages in listed.values())
    where = what if web else f"Page {first + 1}"
    return [_finding("known_scam", "flag", None if web else first, f"{where} links to known scam sites.")]


def typed_scam_finding() -> Finding:
    """A typed link that is on the scam list, or redirects to a listed site: never opened."""
    return _finding("known_scam", "reject", None, "This link goes to a known scam site.")


def typed_listed(url: str) -> bool:
    return scam_list.current().listed(link_host(url))
