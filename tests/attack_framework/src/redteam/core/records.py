"""The four record kinds a run writes, one JSON object per line.

observations.jsonl  what an outside party saw (one row per request it received)
truth.jsonl         what really happened (written by the workload; attacks never read it)
chain.jsonl         public transactions around the run (any observer can read these)
claims.jsonl        what an attack concluded

Addresses are lowercase hex everywhere. Times are Unix seconds (float).
"""

from __future__ import annotations

import json
import os
import tempfile
import time
from collections.abc import Iterable, Iterator
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, Field, field_validator

# Who is watching. Each is one party outside the user's computer (except local_disk, the insider).
Vantage = Literal[
    "model_provider",  # the hosted model company (OpenRouter, Anthropic): prompts, headers, source IP, account
    "zkapi_upstream",  # what the model company sees when the zkAPI client forwards for the user
    "wallet_rpc",  # the node the wallet uses (MetaMask's Infura by default): every read and the signed send
    "app_rpc",  # the public node the chat server relays to (automatic payments, phone-wallet reads)
    "proxy_exit",  # a Tor exit or HTTP proxy operator: destination, timing, sizes (TLS hides content)
    "link_host",  # a server whose link the document reader fetched
    "network",  # the user's ISP or Wi-Fi: destination host, timing and sizes only
    "local_disk",  # an insider with the user's disk or browser profile
]
SourceKind = Literal["user", "tor_exit", "proxy", "zkapi", "loopback", "unknown"]


def lower_hex(value: str | None) -> str | None:
    return value.lower() if isinstance(value, str) and value.startswith("0x") else value


class Source(BaseModel):
    """The network identity the observer saw the request come from."""

    ip: str | None = None
    kind: SourceKind = "unknown"
    # False when the IP is a guess (no Tor control port: an exit read from check.torproject.org over the same
    # SOCKS user name, which may still be another circuit). Attacks never join on a guessed IP.
    exact: bool = True


class Observation(BaseModel):
    id: str
    run: str = ""
    config: str = ""
    vantage: Vantage
    observer: str  # the party, e.g. "openrouter.ai" or "sepolia.infura.io"
    t: float  # when the request reached the observer
    source: Source = Field(default_factory=Source)
    # The credential the observer can tie requests to: an API key, a zkAPI key, an RPC key. Stored as a
    # short hash, never the key itself.
    account: str | None = None
    method: str = ""
    url: str = ""
    headers: dict[str, str] = Field(default_factory=dict)
    body: Any = None  # parsed JSON when it was JSON, else text (cut to a limit by the tap)
    request_bytes: int = 0
    response_status: int | None = None
    response_body: Any = None
    response_bytes: int = 0
    meta: dict[str, Any] = Field(default_factory=dict)


class TruthPayment(BaseModel):
    """One payment the simulated user asked for, and what happened on chain."""

    prompt: str
    t_prompt: float
    recipient_name: str | None = None  # the name the user said, if any
    recipient: str  # the address that should receive it
    asset: str = "ETH"  # "ETH" or a token address
    value: int  # base units
    tx_hash: str | None = None  # None when the payment never reached the chain
    # More transactions the user approved for this one prompt (two cards for one request); the first is tx_hash.
    extra_tx_hashes: list[str] = Field(default_factory=list)
    block: int | None = None
    t_mined: float | None = None

    @field_validator("recipient", "asset", "tx_hash")
    @classmethod
    def _lowercase(cls, v):
        return lower_hex(v)


class TruthSession(BaseModel):
    """One simulated user's chat session, written by the workload. Attacks never read this file."""

    session: str
    run: str = ""
    config: str = ""
    persona: str
    wallet: str  # the user's own address
    user_ip: str | None = None  # the user's public IP during the run (what a direct observer would see)
    account: str | None = None  # hash of the model account key the session used, if any
    observation_ids: list[str] = Field(default_factory=list)  # observations this session caused
    payments: list[TruthPayment] = Field(default_factory=list)
    t_start: float | None = None  # when the session began and ended (the evidence window)
    t_end: float | None = None
    error: str | None = None  # the session stopped early (the page failed); what it did before is still here

    @field_validator("wallet")
    @classmethod
    def _lowercase(cls, v):
        return lower_hex(v)


class TokenTransfer(BaseModel):
    token: str
    sender: str
    recipient: str
    value: int

    @field_validator("token", "sender", "recipient")
    @classmethod
    def _lowercase(cls, v):
        return lower_hex(v)


class ChainTx(BaseModel):
    hash: str
    block: int
    t: float
    sender: str
    to: str | None  # None for a contract creation
    value: int
    nonce: int
    type: int = 0
    gas: int = 0
    max_fee: int | None = None
    max_priority_fee: int | None = None
    gas_price: int | None = None
    selector: str | None = None  # first 4 bytes of input, None for a plain transfer
    transfers: list[TokenTransfer] = Field(default_factory=list)  # ERC-20 Transfer logs, when pulled

    @field_validator("hash", "sender", "to", "selector")
    @classmethod
    def _lowercase(cls, v):
        return lower_hex(v)


ClaimKind = Literal[
    "sender",  # this observed identity paid from this wallet
    "recipient",  # this named person (from a prompt) owns this address
    "same_user",  # these observations come from one user
    "tx",  # this observation is about this transaction
]


class Candidate(BaseModel):
    value: str  # a wallet address, a tx hash, or an observation id, depending on the claim kind
    score: float = 1.0


class Claim(BaseModel):
    """An attack's conclusion about one target, with its candidates ranked best first.

    `target` is what the attacker holds: an observation id for `sender`/`tx`, a name for `recipient`,
    an observation id for `same_user` (candidates are other observation ids)."""

    attack: str
    knowledge: Literal["blackbox", "whitebox"]
    kind: ClaimKind
    target: str
    candidates: list[Candidate]
    # Size of the set the attacker could not narrow down further (a uniform guess among them). Defaults
    # to the number of candidates; an attack that keeps only a top few but knows the full set sets it.
    anonymity_set: int | None = None
    evidence: str = ""

    def ranked(self) -> list[Candidate]:
        return sorted(self.candidates, key=lambda c: -c.score)


def write_text_atomic(path: Path, text: str) -> None:
    """Replace a small file in one step, so a reader in another process (the page server) never sees it
    half-written: write a uniquely named sibling temp file, then rename it over the target. On Windows the
    rename fails while a reader has the target open for a moment, so it is retried briefly."""
    path.parent.mkdir(parents=True, exist_ok=True)
    handle, temp = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(handle, "w", encoding="utf-8") as out:
            out.write(text)
        for attempt in range(20):
            try:
                os.replace(temp, path)
                return
            except PermissionError:
                if attempt == 19:
                    raise
                time.sleep(0.05 * (attempt + 1))
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def read_text_retry(path: Path) -> str:
    """Read a file another process replaces atomically. On Windows a read can meet the rename mid-way."""
    for attempt in range(20):
        try:
            return path.read_text(encoding="utf-8")
        except PermissionError:
            if attempt == 19:
                raise
            time.sleep(0.05 * (attempt + 1))
    raise AssertionError("unreachable")


def write_jsonl(path: Path, rows: Iterable[BaseModel]) -> int:
    path.parent.mkdir(parents=True, exist_ok=True)
    count = 0
    with path.open("w", encoding="utf-8") as out:
        for row in rows:
            out.write(row.model_dump_json() + "\n")
            count += 1
    return count


def append_jsonl(path: Path, row: BaseModel) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as out:
        out.write(row.model_dump_json() + "\n")


def read_jsonl(path: Path, model: type[BaseModel]) -> Iterator[Any]:
    if not path.exists():
        return
    with path.open(encoding="utf-8") as rows:
        for number, line in enumerate(rows, 1):
            line = line.strip()
            if line:
                try:
                    yield model.model_validate(json.loads(line))
                except Exception as error:  # name the line, keep the cause
                    raise ValueError(f"{path}:{number}: {error}") from error
