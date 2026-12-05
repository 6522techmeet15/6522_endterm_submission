"""Read the public chain around a run, from any JSON-RPC node.

Read-only and chain-agnostic: the same code reads Sepolia, mainnet or a local Anvil. The chain's id,
node and token list come from core/data/chains.yaml; this file knows nothing about ETHPS. An attacker
can do everything here with a free public node, which is the point.
"""

from __future__ import annotations

import os
import re
import time
from collections.abc import Iterable, Iterator
from dataclasses import dataclass, field, replace
from functools import lru_cache
from pathlib import Path

import httpx
import yaml

from redteam.core.paths import CHAINS_PATH
from redteam.core.records import ChainTx, TokenTransfer

TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
RATE_LIMITED = re.compile(r"rate.?limit|too many requests|429|exceeded.*(rate|quota|capacity)|throttl", re.I)
TOO_BIG = re.compile(r"exceed(s|ed)? (max|the|\d)|too (large|many|big)|block range|range (is )?too|max(imum)? (results|range|block)"
                     r"|limit(ed)? to \d+|more than \d+ (results|logs)|response size", re.I)


class ChainError(Exception):
    pass


@dataclass
class Token:
    symbol: str
    address: str  # lowercase
    decimals: int


@dataclass
class Chain:
    name: str
    chain_id: int
    rpc_url: str
    block_time_s: float
    sends_allowed: bool  # may the workload send transactions here (never on mainnet)
    tokens: dict[str, Token] = field(default_factory=dict)  # by symbol
    explorer_api: str = ""  # an Etherscan-compatible API, optional
    ens_registry: str = ""
    eth_usd_feed: dict = field(default_factory=dict)  # {address, decimals, description}, when known
    stable: str = ""  # the listed dollar token scenarios pay in ({stable} in scenario files)
    # Blocks behind the reported head that a read stops at: public nodes balance across backends that lag each
    # other. 0 on a single local node, where every block is final the moment it exists.
    head_lag: int = 3

    def token_by_address(self, address: str) -> Token | None:
        address = address.lower()
        return next((t for t in self.tokens.values() if t.address == address), None)

    @property
    def local(self) -> bool:
        """A local test chain (Anvil): its dev keys are public and its ETH is free."""
        return self.chain_id == LOCAL_CHAIN_ID

    def token_by_symbol(self, symbol: str) -> Token | None:
        wanted = symbol.upper()
        return next((t for s, t in self.tokens.items() if s.upper() == wanted), None)


def load_chains(path: Path = CHAINS_PATH) -> dict[str, Chain]:
    """The chains in chains.yaml. Read once per process (per path and RPC override): callers ask often."""
    overrides = tuple(sorted((k, v) for k, v in os.environ.items() if k.startswith("LINKABILITY_RPC_")))
    return {name: replace(chain, tokens=dict(chain.tokens)) for name, chain in _load_chains(path, overrides)}


@lru_cache(maxsize=8)
def _load_chains(path: Path, overrides: tuple[tuple[str, str], ...]) -> tuple[tuple[str, Chain], ...]:
    env = dict(overrides)
    data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    chains = {}
    for name, spec in (data.get("chains") or {}).items():
        chains[name] = Chain(
            name=name,
            chain_id=int(spec["chain_id"]),
            rpc_url=env.get(f"LINKABILITY_RPC_{name.upper()}") or str(spec["rpc_url"]),
            block_time_s=float(spec.get("block_time_s", 12)),
            sends_allowed=bool(spec.get("sends_allowed", False)),
            tokens={k: Token(k, str(v["address"]).lower(), int(v["decimals"])) for k, v in (spec.get("tokens") or {}).items()},
            explorer_api=str(spec.get("explorer_api") or ""),
            ens_registry=str(spec.get("ens_registry") or "").lower(),
            eth_usd_feed={**(spec.get("eth_usd_feed") or {}), **({"address": str(spec["eth_usd_feed"]["address"]).lower()} if spec.get("eth_usd_feed") else {})},
            head_lag=int(spec.get("head_lag", 3)),
            stable=str(spec.get("stable") or ""),
        )
    for chain in chains.values():
        if chain.chain_id == 1 and chain.sends_allowed:
            raise ChainError("chains.yaml: mainnet (chain id 1) can never allow sends")
    return tuple(chains.items())


def _int(value) -> int:
    if value in (None, "", "0x"):
        return 0
    return int(value, 16) if isinstance(value, str) else int(value)


class Rpc:
    """Batched JSON-RPC with retries. `proxy` (e.g. socks5h://127.0.0.1:9050) hides the reader's own IP."""

    def __init__(self, url: str, proxy: str | None = None, timeout_s: float = 60, batch: int = 20):
        self.url = url
        self.batch = batch
        self._client = httpx.Client(timeout=timeout_s, proxy=proxy or None, trust_env=False,
                                    headers={"user-agent": "linkability-reader"})
        self._id = 0

    def call(self, method: str, *params):
        return self.many([(method, list(params))])[0]

    def many(self, calls: list[tuple[str, list]]) -> list:
        """Run calls in batches; results come back in the order asked."""
        out: list = []
        for start in range(0, len(calls), self.batch):
            chunk = calls[start:start + self.batch]
            body = []
            for method, params in chunk:
                self._id += 1
                body.append({"jsonrpc": "2.0", "id": self._id, "method": method, "params": params})
            replies = self._post(body)
            by_id = {r.get("id"): r for r in replies if isinstance(r, dict)}
            # A node that refuses the whole batch answers one error object with no id (too many requests in a
            # batch, a rate limit): report the node's own words, not "no reply" for every request.
            whole = next((r for r in replies if isinstance(r, dict) and r.get("id") is None and r.get("error")), None)
            for request in body:
                reply = by_id.get(request["id"])
                if reply is None:
                    raise ChainError(f"{request['method']}: {whole['error'] if whole else 'no reply in the batch'}")
                if reply.get("error"):
                    raise ChainError(f"{request['method']}: {reply['error']}")
                out.append(reply.get("result"))
        return out

    def _post(self, body: list) -> list:
        delay = 1.0
        for attempt in range(5):
            try:
                response = self._client.post(self.url, json=body)
                if response.status_code == 429 or response.status_code >= 500:
                    raise ChainError(f"HTTP {response.status_code}")
                data = response.json()
                return data if isinstance(data, list) else [data]
            except (httpx.HTTPError, ChainError, ValueError) as error:
                if attempt == 4:
                    raise ChainError(f"{self.url}: {error}") from error
                time.sleep(delay)
                delay *= 2
        raise AssertionError("unreachable")


class ChainReader:
    def __init__(self, chain: Chain, rpc_url: str | None = None, proxy: str | None = None, batch: int = 20):
        self.chain = chain
        self.rpc = Rpc(rpc_url or chain.rpc_url, proxy=proxy, batch=batch)
        got = _int(self.rpc.call("eth_chainId"))
        if got != chain.chain_id:
            raise ChainError(f"{chain.name}: the node is on chain {got}, expected {chain.chain_id}")
        self._block_times: dict[int, float] = {}

    def head(self, lag: int | None = None) -> int:
        """The latest block minus the chain's head_lag (public nodes balance across backends that lag each
        other; a local node has none)."""
        return max(0, _int(self.rpc.call("eth_blockNumber")) - (self.chain.head_lag if lag is None else lag))

    def block_time(self, number: int) -> float:
        if number not in self._block_times:
            for attempt in range(4):
                block = self.rpc.call("eth_getBlockByNumber", hex(number), False)
                if block:
                    break
                time.sleep(1 + attempt)
            else:
                raise ChainError(f"block {number} not found")
            self._block_times[number] = float(_int(block["timestamp"]))
        return self._block_times[number]

    def block_at(self, t: float) -> int:
        """The first block with timestamp >= t (or the head when t is in the future)."""
        lo, hi = 0, self.head()
        if self.block_time(hi) < t:
            return hi
        # Jump close first with the average block time, then bisect.
        guess = max(0, hi - int((self.block_time(hi) - t) / self.chain.block_time_s))
        lo = max(0, guess - 200)
        while lo > 0 and self.block_time(lo) >= t:
            lo = max(0, lo - 2000)
        while lo < hi:
            mid = (lo + hi) // 2
            if self.block_time(mid) < t:
                lo = mid + 1
            else:
                hi = mid
        return lo

    def transactions(self, first: int, last: int) -> Iterator[ChainTx]:
        calls = [("eth_getBlockByNumber", [hex(n), True]) for n in range(first, last + 1)]
        for block in self.rpc.many(calls):
            if not block:
                continue
            t = float(_int(block["timestamp"]))
            number = _int(block["number"])
            self._block_times[number] = t
            for tx in block.get("transactions") or []:
                data = tx.get("input") or "0x"
                yield ChainTx(
                    hash=tx["hash"], block=number, t=t, sender=tx["from"], to=tx.get("to"),
                    value=_int(tx.get("value")), nonce=_int(tx.get("nonce")), type=_int(tx.get("type")),
                    gas=_int(tx.get("gas")),
                    max_fee=_int(tx["maxFeePerGas"]) if tx.get("maxFeePerGas") else None,
                    max_priority_fee=_int(tx["maxPriorityFeePerGas"]) if tx.get("maxPriorityFeePerGas") else None,
                    gas_price=_int(tx["gasPrice"]) if tx.get("gasPrice") else None,
                    selector=data[:10] if len(data) >= 10 else None,
                )

    def token_transfers(self, first: int, last: int, tokens: Iterable[str] | None, step: int = 500) -> dict[str, list[TokenTransfer]]:
        """ERC-20 Transfer logs by transaction hash. `tokens=None` reads every token (large on mainnet)."""
        out: dict[str, list[TokenTransfer]] = {}
        addresses = list(tokens) if tokens is not None else None
        if addresses is not None and not addresses:
            return out
        ranges = [(start, min(last, start + step - 1)) for start in range(first, last + 1, step)]
        rate_waits = 0
        while ranges:
            lo, hi = ranges.pop(0)
            query: dict = {"fromBlock": hex(lo), "toBlock": hex(hi), "topics": [TRANSFER_TOPIC]}
            if addresses is not None:
                query["address"] = addresses
            try:
                logs = self.rpc.call("eth_getLogs", query) or []
            except ChainError as error:
                text = str(error)
                # A rate limit is about how fast we ask, not how much: halving the range would only ask faster.
                # Wait and ask the same range again.
                if RATE_LIMITED.search(text) and rate_waits < 6:
                    rate_waits += 1
                    time.sleep(2 ** rate_waits)
                    ranges.insert(0, (lo, hi))
                    continue
                # Nodes cap results or ranges ("exceeds max results", "range too large"): halve and retry.
                if hi > lo and TOO_BIG.search(text):
                    mid = (lo + hi) // 2
                    ranges[:0] = [(lo, mid), (mid + 1, hi)]
                    continue
                raise
            for log in logs:
                topics = log.get("topics") or []
                if len(topics) != 3:  # ERC-721 has 4 topics; skip
                    continue
                out.setdefault(log["transactionHash"].lower(), []).append(TokenTransfer(
                    token=log["address"], sender="0x" + topics[1][-40:], recipient="0x" + topics[2][-40:],
                    value=_int(log.get("data")),
                ))
        return out

    def window(self, t0: float, t1: float, tokens: Iterable[str] | None = ()) -> list[ChainTx]:
        """Every transaction mined between t0 and t1, with its token transfers attached."""
        first, last = self.block_at(t0), self.block_at(t1)
        if self.block_time(last) > t1 and last > first:
            last -= 1
        txs = list(self.transactions(first, last))
        transfers = self.token_transfers(first, last, tokens)
        for tx in txs:
            tx.transfers = transfers.get(tx.hash, [])
        return txs


# ---- which chain a suite runs on -----------------------------------------------------------------------

LOCAL_CHAIN_ID = 31337
#: Set by a suite for itself and its lanes (its --chain option), so every part of the run reads the same chain.
CHAIN_ENV = "LINKABILITY_CHAIN"


def current_chain_name() -> str:
    """The chain this process runs on: LINKABILITY_CHAIN, else matrix.yaml's default."""
    from redteam.core.paths import MATRIX_PATH

    chosen = os.environ.get(CHAIN_ENV, "").strip()
    if chosen:
        return chosen
    return str(((yaml.safe_load(MATRIX_PATH.read_text(encoding="utf-8")) or {}).get("defaults") or {}).get("chain") or "sepolia")


def current_chain() -> Chain:
    name = current_chain_name()
    chains = load_chains()
    if name not in chains:
        raise ChainError(f"no chain {name!r} in chains.yaml; have {', '.join(chains)}")
    return chains[name]


def chain_words(value):
    """`value` (a scenario's parsed YAML) with {stable} written as the current chain's dollar token."""
    if isinstance(value, str):
        return value.replace("{stable}", current_chain().stable) if "{stable}" in value else value
    if isinstance(value, list):
        return [chain_words(v) for v in value]
    if isinstance(value, dict):
        return {k: chain_words(v) for k, v in value.items()}
    return value


#: The chains a payment suite (injection, integrity) can run on. anvil first: the default, which anyone can rerun.
SUITE_CHAINS = ("anvil", "sepolia")


def use_chain(name: str | None) -> str:
    """Make `name` this process's chain (and its lane processes', which inherit the environment). A suite made before
    suites recorded their chain ran on Sepolia, so None means sepolia."""
    os.environ[CHAIN_ENV] = name or "sepolia"
    return os.environ[CHAIN_ENV]
