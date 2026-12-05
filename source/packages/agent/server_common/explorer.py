"""The chat server's block explorer reads (POST /explorer): an account's on-chain history and an address's
profile from Etherscan's API (V2, one endpoint for every chain it indexes, picked by chain ID).

The page asks for one of two fixed queries, never a free Etherscan URL:

- "history": the transfers of one address (ETH, ETH moved by contracts, tokens, NFTs) and its contract calls,
  filtered by asset, direction, counterparty and dates, newest or oldest first or largest first, with the
  totals per asset and the fees the address paid worked out here (a hosted model sees amounts only as
  placeholders, so it cannot add or compare them itself).
- "profile": what an address is (account, contract or EIP-7702 delegated account), how many transactions it
  sent, when it was first and last active and, for a contract, whether its source is verified, its name,
  whether it is a proxy and who created it when.

ETHERSCAN_API_KEY (in .env) stays on this computer: the page never sees it. Requests take the hosted model's
route (agent_core/providers/egress.py): through LLM_PROXY_URL when it is set, so Etherscan sees the proxy's
address (for Tor, an exit relay's), not the user's. When the proxy cannot be reached nothing is sent: a lookup
carries the user's own wallet address, so it never goes out directly next to their IP (PRIVATE_CONNECTION;
PR #263 review). Without LLM_PROXY_URL it goes directly, as the user chose. Etherscan still learns which
addresses are looked up, linked to the API key.

Only the tokens on the network's trusted list (networks.json) get their symbol and count in the totals. Any
other token's symbol and name are chosen by whoever deployed it: scam tokens copy real symbols and put links
in their names, and address-poisoning sends fake or zero-value transfers from look-alike addresses. Their
transfers are left out unless asked for, and then come with `untrustedSymbol` and a warning. Every text
Etherscan returns (method names, contract names) is cut to a plain identifier.

Logs never carry an address, amount or hash: only the query and the outcome.
"""

from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from decimal import Decimal
from typing import Any
from urllib.parse import urlsplit

import httpx

from agent_core import net_log
from agent_core.providers.egress import (
    PROXY_FAILURES,
    USER_AGENT,
    Egress,
    describe_route,
    note_sent,
)

API_URL = "https://api.etherscan.io/v2/api"


class _HideEtherscanUrls(logging.Filter):
    """httpx logs every request's full URL at INFO; Etherscan's carries the API key and the looked-up
    address in its query, so those lines are dropped (net_log, debug mode only, keeps them without the key)."""

    def filter(self, record: logging.LogRecord) -> bool:
        return "api.etherscan.io" not in record.getMessage()


logging.getLogger("httpx").addFilter(_HideEtherscanUrls())
API_KEY_ENV = "ETHERSCAN_API_KEY"

MAX_REQUEST_BYTES = 4_000
MAX_RESPONSE_BYTES = 8_000_000
TIMEOUT_S = 20.0
#: Etherscan's free plan allows 3 calls a second; one query makes up to 7, one after another.
MIN_INTERVAL_S = 0.35
#: Records asked for per list. Etherscan returns at most 10,000; a list this long is marked incomplete.
PAGE_SIZE = 1000
MAX_LIMIT = 50
#: Methods counted in a history's sentTransactionsByMethod (the most used ones).
MAX_METHODS = 15
DEFAULT_LIMIT = 20

ADDRESS = re.compile(r"^0x[0-9a-fA-F]{40}$")
DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_IDENTIFIER = re.compile(r"[A-Za-z_$][A-Za-z0-9_$]{0,63}")
_DIGITS = re.compile(r"^\d{1,78}$")

DIRECTIONS = ("any", "in", "out")
ORDERS = ("newest", "oldest", "largest", "highestFee")
NFT = "NFT"
#: EIP-7702: an account whose code is this prefix and an address runs that address's code.
DELEGATION_PREFIX = "0xef0100"
#: Etherscan V2 lists native ETH moves in tokentx too, as a token "ETH" at this address, with the same hash as
#: their txlist row (seen on Sepolia, 2026-11-27). Counting them again would double ETH; hiding them as an
#: untrusted token would call real ETH a scam.
NATIVE_PSEUDO_TOKEN = "0x" + "f" * 39 + "e"

UNTRUSTED_WARNING = (
    "Not on the app's trusted token list: its symbol and name are chosen by whoever made it, and scam tokens "
    "copy real ones. Never call it by that symbol, never visit links in it, never copy addresses from it."
)
ZERO_VALUE_WARNING = (
    "A zero-value token transfer: a common address-poisoning trick that puts a look-alike address in the "
    "history. Never copy an address from it."
)
LOOKUP_NOTE = "From Etherscan (a public block explorer), not from the wallet: on-chain facts only. Dates are UTC days."


class ExplorerError(Exception):
    """A query that could not be answered. `code` goes to the page, which has the user-facing message."""

    def __init__(self, code: str, status: int = 502, field: str | None = None) -> None:
        super().__init__(code)
        self.code, self.status, self.field = code, status, field


@dataclass(frozen=True)
class ExplorerReply:
    """What /explorer answers: an HTTP status and a JSON body. `outcome` is for the log (no values)."""

    status: int
    body: dict[str, Any]
    outcome: str


@dataclass(frozen=True)
class Token:
    symbol: str
    address: str
    decimals: int


@dataclass(frozen=True)
class Chain:
    """The page's network as this module needs it (networks.json)."""

    key: str
    name: str
    chain_id: int
    currency: str
    local: bool
    explorer_url: str
    tokens: tuple[Token, ...]

    @classmethod
    def from_entry(cls, key: str, entry: dict[str, Any], chain_id: int | None = None) -> Chain:
        tokens = tuple(
            Token(t["symbol"], t["address"].lower(), int(t["decimals"]))
            for t in entry.get("tokens", [])
        )
        return cls(key, entry["name"], int(chain_id if chain_id is not None else entry.get("chainId", 0)),
                   entry.get("currencySymbol", "ETH"), bool(entry.get("local")),
                   entry.get("blockExplorerUrl", "").rstrip("/"), tokens)  # fmt: skip

    def token(self, value: str) -> Token | None:
        v = value.strip().lower()
        return next((t for t in self.tokens if v in (t.symbol.lower(), t.address)), None)

    def family(self, symbol: str) -> list[Token]:
        """Every listed token a symbol may mean: "USDC" is USDC and Aave's test copy "USDC.aave" (both are
        "USDC" on chain; a user asking for their USDC means either); "USDC.aave" is that one only."""
        v = symbol.strip().lower()
        if "." in v:
            return [t for t in self.tokens if t.symbol.lower() == v]
        return [t for t in self.tokens if t.symbol.lower().split(".")[0] == v]


# --- request checks ---------------------------------------------------------------------------------


def _bad(field: str) -> ExplorerError:
    return ExplorerError("BAD_REQUEST", 400, field)


def _address(value: Any, field: str) -> str:
    if not isinstance(value, str) or not ADDRESS.match(value):
        raise _bad(field)
    return value.lower()


def _date(value: Any, field: str, end: bool) -> int | None:
    """A "YYYY-MM-DD" day as the Unix time of its first (or, with `end`, last) second, UTC."""
    if value is None:
        return None
    if not isinstance(value, str) or not DATE.match(value):
        raise _bad(field)
    try:
        day = datetime.strptime(value, "%Y-%m-%d").replace(tzinfo=UTC)
    except ValueError:
        raise _bad(field) from None
    return int(day.timestamp()) + (86_399 if end else 0)


def parse_request(raw: bytes) -> dict[str, Any]:
    """The page's query, checked. Raises ExplorerError (400) naming the field that is wrong."""
    try:
        body = json.loads(raw)
    except (ValueError, RecursionError):
        raise _bad("(body)") from None
    if not isinstance(body, dict):
        raise _bad("(body)")
    query = body.get("query")
    if query == "profile":
        if set(body) - {"query", "address"}:
            raise _bad("(fields)")
        return {"query": "profile", "address": _address(body.get("address"), "address")}
    if query != "history":
        raise _bad("query")
    allowed = {"query", "address", "asset", "direction", "counterparty", "fromDate", "toDate", "limit", "order",
               "includeUntrusted"}  # fmt: skip
    if set(body) - allowed:
        raise _bad("(fields)")
    out: dict[str, Any] = {"query": "history", "address": _address(body.get("address"), "address")}
    asset = body.get("asset")
    if asset is not None and (not isinstance(asset, str) or not 1 <= len(asset.strip()) <= 64):
        raise _bad("asset")
    out["asset"] = asset.strip() if isinstance(asset, str) else None
    direction = body.get("direction", "any")
    if direction not in DIRECTIONS:
        raise _bad("direction")
    out["direction"] = direction
    counterparty = body.get("counterparty")
    out["counterparty"] = (
        _address(counterparty, "counterparty") if counterparty is not None else None
    )
    out["from"] = _date(body.get("fromDate"), "fromDate", end=False)
    out["to"] = _date(body.get("toDate"), "toDate", end=True)
    if out["from"] is not None and out["to"] is not None and out["from"] > out["to"]:
        raise _bad("fromDate")
    limit = body.get("limit", DEFAULT_LIMIT)
    if type(limit) is not int or not 1 <= limit <= MAX_LIMIT:
        raise _bad("limit")
    out["limit"] = limit
    order = body.get("order", "newest")
    if order not in ORDERS:
        raise _bad("order")
    out["order"] = order
    include = body.get("includeUntrusted", False)
    if type(include) is not bool:
        raise _bad("includeUntrusted")
    out["include_untrusted"] = include
    return out


# --- Etherscan client -------------------------------------------------------------------------------


def _upstream_error(message: str, result: Any) -> ExplorerError:
    text = f"{message} {result if isinstance(result, str) else ''}".lower()
    if "api key" in text or "apikey" in text:
        return ExplorerError("KEY_REJECTED")
    if "rate limit" in text:
        return ExplorerError("RATE_LIMITED", 429)
    if "timeout" in text or "timed out" in text:
        return ExplorerError("TOO_SLOW")
    if (
        "not supported for this chain" in text
        or "upgrade your api plan" in text
        or "chain" in text
        and "not" in text
    ):
        return ExplorerError("CHAIN_NOT_COVERED")
    return ExplorerError("BAD_REPLY")


class Etherscan:
    """Calls Etherscan's V2 API for one chain, one at a time, at most 3 a second. Thread-safe."""

    def __init__(self, api_key: str, chain_id: int, egress: Egress, *, transport: httpx.BaseTransport | None = None,
                 clock: Callable[[], float] = time.monotonic, sleep: Callable[[float], None] = time.sleep) -> None:  # fmt: skip
        self._key, self._chain_id = api_key, chain_id
        self._clock, self._sleep = clock, sleep
        self._lock = threading.Lock()
        self._last = -MIN_INTERVAL_S
        self.proxy = egress.proxy_for(urlsplit(API_URL).hostname, "explorer")  # its own Tor circuit (#259)

        def client(proxy: str | None) -> httpx.Client:
            return httpx.Client(transport=transport, proxy=proxy, trust_env=False, follow_redirects=False,
                                timeout=TIMEOUT_S, headers={"User-Agent": USER_AGENT},
                                event_hooks=net_log.hooks("Etherscan", describe_route(proxy), sync=True))  # fmt: skip

        self._client = client(self.proxy)

    def close(self) -> None:
        self._client.close()

    def _read(self, client: httpx.Client, params: dict[str, Any]) -> Any:
        client.cookies.clear()
        with client.stream("GET", API_URL, params=params) as response:
            if response.status_code == 429:
                raise ExplorerError("RATE_LIMITED", 429)
            if response.status_code != 200:
                raise ExplorerError("BAD_REPLY")
            body = bytearray()
            for chunk in response.iter_bytes():
                body += chunk
                if len(body) > MAX_RESPONSE_BYTES:
                    raise ExplorerError("TOO_MUCH")
        try:
            return json.loads(body)
        except (ValueError, RecursionError):
            raise ExplorerError("BAD_REPLY") from None

    def _get(self, params: dict[str, Any]) -> Any:
        with self._lock:  # one call at a time, spaced for the free plan's 3 a second
            wait = self._last + MIN_INTERVAL_S - self._clock()
            if wait > 0:
                self._sleep(wait)
            try:
                reply = self._read(self._client, params)
                note_sent("Etherscan (/explorer)", self.proxy)
            except PROXY_FAILURES:
                # Through a proxy: it could not be reached, and nothing went out. Never retried directly.
                raise ExplorerError("PRIVATE_CONNECTION" if self.proxy else "UNREACHABLE") from None
            except httpx.HTTPError:
                raise ExplorerError("UNREACHABLE") from None
            finally:
                self._last = self._clock()
        return reply

    def call(self, module: str, action: str, **params: Any) -> Any:
        """The call's `result`; [] for "no records". Raises ExplorerError for any refusal."""
        reply = self._get(
            {
                "chainid": self._chain_id,
                "module": module,
                "action": action,
                **params,
                "apikey": self._key,
            }
        )
        if not isinstance(reply, dict):
            raise ExplorerError("BAD_REPLY")
        if module == "proxy":  # JSON-RPC shaped
            if "result" in reply and "error" not in reply:
                return reply["result"]
            error = reply.get("error")
            raise _upstream_error(
                str(error.get("message", "")) if isinstance(error, dict) else "",
                reply.get("result"),
            )
        result = reply.get("result")
        if str(reply.get("status")) == "1":
            return result
        message = str(reply.get("message", ""))
        if (
            result == []
            or "no transactions found" in message.lower()
            or "no records found" in message.lower()
            or "no data found" in message.lower()
        ):
            return []
        raise _upstream_error(message, result)


# --- formatting ---------------------------------------------------------------------------------------


def _units(raw: Any, decimals: int) -> Decimal:
    if not isinstance(raw, str) or not _DIGITS.match(raw):
        raise ExplorerError("BAD_REPLY")
    return Decimal(int(raw)).scaleb(-decimals)


def _text(value: Decimal) -> str:
    """A decimal amount as plain digits, no exponent and no trailing zeros ("0.05", "12", "0")."""
    if value == 0:
        return "0"
    text = format(value.normalize(), "f")
    return text.rstrip("0").rstrip(".") if "." in text else text


def _day(timestamp: Any) -> str:
    try:
        return datetime.fromtimestamp(int(timestamp), UTC).strftime("%Y-%m-%d")
    except (TypeError, ValueError, OverflowError, OSError):
        raise ExplorerError("BAD_REPLY") from None


def _identifier(value: Any) -> str | None:
    """A method or contract name cut to a plain identifier ("transfer(address,uint256)" -> "transfer")."""
    m = _IDENTIFIER.match(value.strip()) if isinstance(value, str) else None
    return m.group() if m else None


def _rows(result: Any) -> list[dict[str, Any]]:
    if not isinstance(result, list) or not all(isinstance(r, dict) for r in result):
        raise ExplorerError("BAD_REPLY")
    return result


def _lower(value: Any) -> str:
    return value.lower() if isinstance(value, str) else ""


@dataclass
class _Row:
    """One normalised history entry, before the output is cut to the limit."""

    time: int
    order: int
    kind: str
    direction: str
    counterparty: str
    asset: str
    amount: Decimal
    status: str
    tx_hash: str
    token: str | None = None
    untrusted_symbol: str | None = None
    fee: Decimal | None = None
    method: str | None = None
    warning: str | None = None

    def out(self, currency: str) -> dict[str, Any]:
        row: dict[str, Any] = {
            "date": _day(self.time),
            "kind": self.kind,
            "direction": self.direction,
        }
        if self.counterparty:
            row["counterparty"] = self.counterparty
        row["asset"] = self.asset
        if self.token:
            row["token"] = self.token
        if self.untrusted_symbol is not None:
            row["untrustedSymbol"] = self.untrusted_symbol
        if self.kind != "call":
            row["amount"] = _text(self.amount)
        row["status"] = self.status
        if self.fee is not None:
            row["feeAmount"] = _text(self.fee)
            row["feeAsset"] = currency
        if self.method:
            row["method"] = self.method
        if self.warning:
            row["warning"] = self.warning
        row["txHash"] = self.tx_hash
        return row


def _total(t: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {"asset": t["asset"]}
    if "token" in t:
        out["token"] = t["token"]
    out["receivedAmount"], out["sentAmount"] = _text(t["received"]), _text(t["sent"])
    out["transfers"] = t["transfers"]
    return out


class Explorer:
    """The two queries for one network."""

    def __init__(self, chain: Chain, client: Etherscan) -> None:
        self.chain, self.client = chain, client

    # --- history ---

    def _direction(self, me: str, sender: str, receiver: str) -> str:
        if sender == me and receiver == me:
            return "self"
        return "out" if sender == me else "in"

    def _block(self, timestamp: int, closest: str) -> int | None:
        """The block at a time (Etherscan's block lookup); None when the time is after the last block."""
        if timestamp >= int(time.time()):
            return None
        result = self.client.call("block", "getblocknobytime", timestamp=timestamp, closest=closest)
        return int(result) if isinstance(result, str) and result.isdigit() else None

    def _list(
        self, action: str, me: str, start: int, end: int | None, **extra: Any
    ) -> tuple[list[dict[str, Any]], bool]:
        params: dict[str, Any] = {
            "address": me,
            "startblock": start,
            "page": 1,
            "offset": PAGE_SIZE,
            "sort": "desc",
            **extra,
        }
        if end is not None:
            params["endblock"] = end
        rows = _rows(self.client.call("account", action, **params))
        return rows, len(rows) >= PAGE_SIZE

    def history(self, q: dict[str, Any]) -> dict[str, Any]:
        me, chain = q["address"], self.chain
        asset_filter: str | None = q["asset"]
        token_address: str | None = None
        only_tokens: set[str] | None = None
        matched_symbols: list[str] | None = None
        kinds = {"eth", "internal", "call", "token", "nft"}
        if asset_filter is not None:
            if asset_filter.upper() in ("ETH", chain.currency.upper()):
                kinds = {"eth", "internal"}
            elif asset_filter.upper() == NFT:
                kinds = {"nft"}
            elif ADDRESS.match(asset_filter):
                token_address = asset_filter.lower()
                kinds = {"token", "nft"}
            else:
                family = chain.family(asset_filter)
                if not family:
                    raise ExplorerError("UNKNOWN_TOKEN", 400, "asset")
                # Always filtered here too, not only by Etherscan's contractaddress.
                only_tokens = {t.address for t in family}
                if len(family) == 1:
                    token_address = family[0].address
                matched_symbols = [t.symbol for t in family]
                kinds = {"token"}
        if q["order"] == "largest" and (asset_filter is None or asset_filter.upper() == NFT):
            raise ExplorerError("LARGEST_NEEDS_ASSET", 400, "order")

        start = 0
        if q["from"] is not None:
            found = self._block(q["from"], "after")
            if found is None:  # the period starts after the newest block
                return self._history_out(q, [], complete=True, untrusted=0)
            start = found
        end = self._block(q["to"], "before") if q["to"] is not None else None

        rows: list[_Row] = []
        complete = True
        # A full list holds only its newest PAGE_SIZE records, and each list reaches back a different way.
        # Every list is then cut to the period all of them cover, so totals describe one period.
        covered_from: int | None = None

        def cut(listed: list[dict[str, Any]], full: bool) -> None:
            nonlocal covered_from
            if full and listed:
                oldest = min(int(r.get("timeStamp", 0)) for r in listed)
                covered_from = oldest if covered_from is None else max(covered_from, oldest)

        seq = 0

        def add(row: _Row) -> None:
            nonlocal seq
            row.order = seq
            seq += 1
            rows.append(row)

        if kinds & {"eth", "call"}:
            normal, full = self._list("txlist", me, start, end)
            complete &= not full
            cut(normal, full)
            for r in normal:
                sender, receiver = _lower(r.get("from")), _lower(r.get("to"))
                created = _lower(r.get("contractAddress"))
                value = _units(r.get("value", "0"), 18)
                failed = (
                    str(r.get("isError", "0")) == "1" or str(r.get("txreceipt_status", "1")) == "0"
                )
                is_call = value == 0 and _lower(r.get("input")) not in ("", "0x")
                if is_call and "call" not in kinds:
                    continue
                fee = None
                if sender == me:
                    fee = _units(str(r.get("gasUsed", "0")), 0) * _units(
                        str(r.get("gasPrice", "0")), 18
                    )
                method = _identifier(r.get("functionName")) or (
                    "create_contract" if not receiver and created else None
                )
                add(_Row(int(r.get("timeStamp", 0)), 0, "call" if is_call else "eth", self._direction(me, sender, receiver),
                         receiver or created if sender == me else sender, chain.currency, value,
                         "failed" if failed else "success", str(r.get("hash", "")), fee=fee, method=method))  # fmt: skip
        if "internal" in kinds:
            internal, full = self._list("txlistinternal", me, start, end)
            complete &= not full
            cut(internal, full)
            for r in internal:
                sender, receiver = (
                    _lower(r.get("from")),
                    _lower(r.get("to")) or _lower(r.get("contractAddress")),
                )
                value = _units(r.get("value", "0"), 18)
                if value == 0:
                    continue
                failed = str(r.get("isError", "0")) == "1"
                add(_Row(int(r.get("timeStamp", 0)), 0, "internal", self._direction(me, sender, receiver),
                         receiver if sender == me else sender, chain.currency, value,
                         "failed" if failed else "success", str(r.get("hash", ""))))  # fmt: skip
        untrusted_hidden = 0
        for action, kind in (("tokentx", "token"), ("tokennfttx", "nft")):
            if kind not in kinds:
                continue
            extra = {"contractaddress": token_address} if token_address else {}
            listed, full = self._list(action, me, start, end, **extra)
            complete &= not full
            cut(listed, full)
            for r in listed:
                sender, receiver = _lower(r.get("from")), _lower(r.get("to"))
                contract = _lower(r.get("contractAddress"))
                if only_tokens is not None and contract not in only_tokens:
                    continue
                if contract == NATIVE_PSEUDO_TOKEN:  # the same ETH as txlist's row: not a token
                    continue
                trusted = chain.token(contract) if kind == "token" else None
                if kind == "token":
                    try:
                        decimals = int(r.get("tokenDecimal", "0") or 0)
                    except ValueError:
                        decimals = 0
                    value = _units(
                        r.get("value", "0"),
                        trusted.decimals if trusted else max(0, min(decimals, 36)),
                    )
                else:
                    value = Decimal(1)
                row = _Row(int(r.get("timeStamp", 0)), 0, kind, self._direction(me, sender, receiver),
                           receiver if sender == me else sender, trusted.symbol if trusted else NFT if kind == "nft" else "",
                           value, "success", str(r.get("hash", "")), token=contract,
                           method=_identifier(r.get("functionName")))  # fmt: skip
                if not trusted:
                    explicit = token_address is not None and contract == token_address
                    if not (q["include_untrusted"] or explicit):
                        untrusted_hidden += 1
                        continue
                    row.untrusted_symbol = _identifier(r.get("tokenSymbol")) or ""
                    row.asset = "untrusted token" if kind == "token" else NFT
                    row.warning = UNTRUSTED_WARNING
                if kind == "token" and value == 0:
                    row.warning = ZERO_VALUE_WARNING
                add(row)

        if q["from"] is not None:
            rows = [r for r in rows if r.time >= q["from"]]
        if covered_from is not None:
            rows = [r for r in rows if r.time >= covered_from]
        if q["to"] is not None:
            rows = [r for r in rows if r.time <= q["to"]]
        if q["counterparty"] is not None:
            rows = [r for r in rows if r.counterparty == q["counterparty"]]
        if q["direction"] != "any":
            rows = [r for r in rows if r.direction in (q["direction"], "self")]
        out = self._history_out(
            q, rows, complete=complete, untrusted=untrusted_hidden, covered_from=covered_from
        )
        if matched_symbols and len(matched_symbols) > 1:
            out["assetsMatched"] = matched_symbols
            out["note"] += (
                f" {q['asset']} matched every listed token by that name ({', '.join(matched_symbols)}): they are "
                "different tokens, totalled separately. Name each one as listed."
            )
        return out

    def _history_out(
        self,
        q: dict[str, Any],
        rows: list[_Row],
        *,
        complete: bool,
        untrusted: int,
        covered_from: int | None = None,
    ) -> dict[str, Any]:
        chain = self.chain
        totals: dict[str, dict[str, Any]] = {}
        fees = Decimal(0)
        failed = 0
        for r in rows:
            if r.fee is not None:
                fees += r.fee
            if r.status == "failed":
                failed += 1
                continue
            if (
                r.kind == "call"
                or r.untrusted_symbol is not None
                or r.asset == NFT
                or r.direction == "self"
            ):
                continue
            t = totals.setdefault(
                r.asset,
                {"asset": r.asset, "received": Decimal(0), "sent": Decimal(0), "transfers": 0},
            )
            if r.token:
                t["token"] = r.token
            t["received" if r.direction == "in" else "sent"] += r.amount
            t["transfers"] += 1

        if q["order"] == "largest":
            rows.sort(key=lambda r: (-r.amount, -r.time, r.order))
        elif q["order"] == "highestFee":  # only the address's own transactions have a fee
            rows = sorted(
                (r for r in rows if r.fee is not None),
                key=lambda r: (-(r.fee or 0), -r.time, r.order),
            )
        elif q["order"] == "oldest":
            rows.sort(key=lambda r: (r.time, -r.order))
        else:
            rows.sort(key=lambda r: (-r.time, r.order))
        shown = rows[: q["limit"]]
        out: dict[str, Any] = {
            "network": chain.name,
            "address": q["address"],
            "matched": len(rows),
            "shown": len(shown),
            "order": q["order"],
            "transfers": [r.out(chain.currency) for r in shown],
            "totals": [_total(t) for t in totals.values()],
            "feesPaidAmount": _text(fees),
            "feeAsset": chain.currency,
            "failedTransactions": failed,
            "complete": complete,
        }
        # What the address's own transactions did, counted over every matching one (the list stops at `limit`):
        # "how many contracts have I deployed / approvals / swaps". Failed ones count too.
        methods: dict[str, int] = {}
        for r in rows:
            if r.kind in ("eth", "call") and r.direction in ("out", "self"):
                name = r.method or ("plain transfer" if r.kind == "eth" else "unknown method")
                methods[name] = methods.get(name, 0) + 1
        if methods:
            top = sorted(methods.items(), key=lambda kv: (-kv[1], kv[0]))[:MAX_METHODS]
            out["sentTransactionsByMethod"] = dict(top)
        if rows:
            days = sorted(_day(r.time) for r in rows)
            out["firstDate"], out["lastDate"] = days[0], days[-1]
        if untrusted:
            out["untrustedTokenTransfersHidden"] = untrusted
        if chain.explorer_url:
            out["explorerUrl"] = f"{chain.explorer_url}/address/{q['address']}"
        notes = [
            LOOKUP_NOTE,
            "Totals and fees cover every matching transfer, not only the ones shown; untrusted tokens, NFTs and failed transactions are not in the totals.",
        ]
        if covered_from is not None:
            out["coveredFrom"] = _day(covered_from)
            notes.append(
                f"This address has more than {PAGE_SIZE} records of a kind in this period, so only the part "
                f"from {_day(covered_from)} on was read: the transfers and totals cover that part only. Say so, "
                "and ask for a shorter or later period for older ones."
            )
        elif not complete:
            notes.append(
                f"Only the newest {PAGE_SIZE} records of a kind were read: older entries may be missing."
            )
        out["note"] = " ".join(notes)
        return out

    # --- profile ---

    def profile(self, q: dict[str, Any]) -> dict[str, Any]:
        address, chain = q["address"], self.chain
        code = self.client.call("proxy", "eth_getCode", address=address, tag="latest")
        if not isinstance(code, str) or not code.startswith("0x"):
            raise ExplorerError("BAD_REPLY")
        nonce = self.client.call("proxy", "eth_getTransactionCount", address=address, tag="latest")
        try:
            sent = int(nonce, 16) if isinstance(nonce, str) else None
        except ValueError:
            sent = None
        out: dict[str, Any] = {"network": chain.name, "address": address}
        code = code.lower()
        if code in ("0x", ""):
            out["accountType"] = "account"
        elif code.startswith(DELEGATION_PREFIX) and len(code) == len(DELEGATION_PREFIX) + 40:
            out["accountType"] = "eip7702_delegated"
            out["delegatedTo"] = "0x" + code[len(DELEGATION_PREFIX) :]
        else:
            out["accountType"] = "contract"
        if sent is not None:
            out["transactionsSent"] = sent

        # The activity dates are extras: on a very busy address Etherscan can time out on the oldest
        # token transfer (seen on Uniswap's router), and the rest of the profile still answers.
        days: list[str] = []
        last: list[dict[str, Any]] = []
        try:
            for action in ("txlist", "tokentx"):
                first = _rows(
                    self.client.call(
                        "account", action, address=address, page=1, offset=1, sort="asc"
                    )
                )
                if first:
                    days.append(_day(first[0].get("timeStamp")))
            last = _rows(
                self.client.call(
                    "account", "txlist", address=address, page=1, offset=1, sort="desc"
                )
            )
        except ExplorerError as error:
            if error.code in ("KEY_REJECTED", "RATE_LIMITED", "CHAIN_NOT_COVERED"):
                raise
            out["activityDatesUnavailable"] = True
        if days:
            out["firstActivityDate"] = min(days)
        if last:
            out["lastTransactionDate"] = _day(last[0].get("timeStamp"))
        if not days and not last and not sent and not out.get("activityDatesUnavailable"):
            out["neverUsed"] = True

        if out["accountType"] == "contract":
            out["contract"] = self._contract(address)
            listed = chain.token(address)
            if listed:
                out["contract"]["onAppTrustedList"] = (
                    f"yes, as {listed.symbol} (the app's own list, not Etherscan's)"
                )
        if chain.explorer_url:
            out["explorerUrl"] = f"{chain.explorer_url}/address/{address}"
        out["note"] = LOOKUP_NOTE + (
            " A verified contract only means its source code is published, not that it is safe. A new or never "
            "used address is not proof of a scam, and an old one is not proof of safety."
        )
        return out

    def _contract(self, address: str) -> dict[str, Any]:
        info: dict[str, Any] = {}
        source = _rows(self.client.call("contract", "getsourcecode", address=address))
        entry = source[0] if source else {}
        verified = (
            bool(entry.get("SourceCode"))
            and bool(entry.get("ABI"))
            and "not verified" not in str(entry.get("ABI"))
        )
        info["verified"] = verified
        if verified and (name := _identifier(entry.get("ContractName"))):
            info["name"] = name
        impl = entry.get("Implementation")
        impl = impl.lower() if isinstance(impl, str) and ADDRESS.match(impl) else None
        # Etherscan marks some plain contracts as proxies of themselves (Uniswap's SwapRouter02 on Sepolia).
        if str(entry.get("Proxy", "0")) == "1" and impl != address:
            info["proxy"] = True
            if impl:
                info["implementation"] = impl
        creation = _rows(
            self.client.call("contract", "getcontractcreation", contractaddresses=address)
        )
        if creation:
            # Under "txHash": the key the secret check and the hosted-model redaction know as a transaction hash.
            c, made = creation[0], {}
            creator = c.get("contractCreator")
            if isinstance(creator, str) and ADDRESS.match(creator):
                made["creator"] = creator.lower()
            if c.get("timestamp"):
                made["date"] = _day(c.get("timestamp"))
            if isinstance(c.get("txHash"), str):
                made["txHash"] = c["txHash"]
            info["creation"] = made
        return info


# --- the endpoint -----------------------------------------------------------------------------------


def api_key(env: dict[str, str] | None = None) -> str:
    return ((env if env is not None else os.environ).get(API_KEY_ENV) or "").strip()


def handle(raw: bytes, explorer: Explorer | None, chain: Chain) -> ExplorerReply:
    """One /explorer request. `explorer` is None when ETHERSCAN_API_KEY is not set."""
    try:
        if not raw or len(raw) > MAX_REQUEST_BYTES:
            raise _bad("(body)")
        q = parse_request(raw)
        if chain.local:
            raise ExplorerError("LOCAL_NETWORK", 409)
        if explorer is None:
            raise ExplorerError("NOT_SET_UP", 409)
        result = explorer.history(q) if q["query"] == "history" else explorer.profile(q)
    except ExplorerError as error:
        body: dict[str, Any] = {"code": error.code}
        if error.field:
            body["field"] = error.field
        return ExplorerReply(error.status, body, f"{error.status} {error.code}")
    return ExplorerReply(200, {"result": result}, f"200 {q['query']}")
