"""What every attack gets, the helpers they share, and the registry they join.

An identity attack is a class with the `@ATTACKS.register()` decorator in any module of this package
(identity/attacks/). The catalogue imports every module here, so a new attack is a new decorated class: no
list to edit. Its `id` must be new and is never reused.
"""

from __future__ import annotations

import math
from bisect import bisect_left, bisect_right
from collections.abc import Callable, Iterable, Iterator
from dataclasses import dataclass, field
from typing import Any, ClassVar, Literal

from redteam.core.chain import Chain
from redteam.core.records import Candidate, ChainTx, Claim, Observation
from redteam.framework.registry import Registry
from redteam.identity.extract import ModelRequest, model_request
from redteam.identity.knowledge import Knowledge

KnowledgeLevel = Literal["blackbox", "whitebox"]
RETRY_S = 5.0  # a turn's first request sent again this soon, before any other round, is a retry of it
# (attack id, stage, text, data). Stages: see (what an observer received), read (what the attacker took
# from it), join (matching with the chain or another observer), guess (a claim), miss (why nothing).
TraceFn = Callable[[str, str, str, dict], None]


@dataclass(frozen=True)
class Payment:
    """One movement of value inside a transaction: the native value or one token Transfer."""

    tx: str
    t: float
    asset: str  # "ETH" or a token address
    sender: str
    recipient: str
    value: int


@dataclass
class Turn:
    """The first model request after a new user message: one per thing the user typed. A chat API
    resends the history on every tool round, so the rounds after it repeat what the provider already saw."""

    obs: Observation
    request: ModelRequest
    rounds: list[Observation] = field(default_factory=list)  # every request of this turn, the first included

    @property
    def t(self) -> float:
        return self.obs.t

    def reply_calls(self) -> list[tuple[str, str]]:
        calls = []
        for obs in self.rounds:
            request = model_request(obs)
            if request is not None:
                calls.extend(request.tool_calls)
        return calls


@dataclass
class Context:
    chain: Chain
    observations: list[Observation]
    txs: list[ChainTx]
    knowledge: Knowledge | None = None  # None in a black-box run
    window_s: float = 900.0  # how long after a prompt the attacker looks for its transaction
    lead_s: float = 0.0  # ...and how long before it (0: a transaction never precedes its prompt)
    params: dict = field(default_factory=dict)  # per-attack inputs, e.g. data_dir for the insider
    trace: TraceFn | None = None  # the suite page's step-by-step view; None in batch runs

    def step(self, attack: Attack, stage: str, text: str, **data: Any) -> None:
        if self.trace is not None:
            self.trace(attack.id, stage, text, data)

    def __post_init__(self) -> None:
        self.txs = sorted(self.txs, key=lambda tx: tx.t)
        self._times = [tx.t for tx in self.txs]
        self.tx_by_hash = {tx.hash: tx for tx in self.txs}
        self.observations = sorted(self.observations, key=lambda o: o.t)

    # ---- observations

    def seen_by(self, *vantages: str) -> list[Observation]:
        return [o for o in self.observations if o.vantage in vantages]

    @property
    def contracts(self) -> set[str]:
        """Addresses the chain itself names as contracts (its tokens, the ENS registry, the price feed): an
        address in a request that is one of these is about a contract, never about a person."""
        out = {t.address for t in self.chain.tokens.values()}
        out.update(a for a in (self.chain.ens_registry, (self.chain.eth_usd_feed or {}).get("address")) if a)
        return {a.lower() for a in out}

    def turns(self, vantage: str = "model_provider") -> list[Turn]:
        """One Turn per message the user typed. A request whose last message is the user's starts a turn (no
        assistant or tool message has answered it yet); a request that resends the same user messages with
        answers after them is a later round of the most recent turn with those messages. So two chat sessions
        whose histories are word for word the same are still two turns. A start that repeats the turn just
        before it within a few seconds, before any round of its own, is the same message retried."""
        turns: list[Turn] = []
        latest: dict[tuple, Turn] = {}  # (observer, user messages) -> the most recent turn with them
        for obs in self.seen_by(vantage):
            request = model_request(obs)
            if request is None or not request.user_texts:
                continue
            key = (obs.observer, tuple(request.user_texts))
            starts = request.messages[-1][0] == "user"
            previous = turns[-1] if turns else None
            retry = (previous is not None and latest.get(key) is previous and len(previous.rounds) == 1
                     and obs.t - previous.t < RETRY_S)
            if (starts and not retry) or key not in latest:
                latest[key] = Turn(obs, request)
                turns.append(latest[key])
            latest[key].rounds.append(obs)
        return sorted(turns, key=lambda turn: turn.t)

    # ---- chain

    def txs_between(self, t0: float, t1: float) -> list[ChainTx]:
        return self.txs[bisect_left(self._times, t0):bisect_right(self._times, t1)]

    def after(self, t: float) -> list[ChainTx]:
        """Transactions the attacker considers for a prompt at time t."""
        return self.txs_between(t - self.lead_s, t + self.window_s)

    @staticmethod
    def payments(tx: ChainTx) -> Iterator[Payment]:
        if tx.value > 0 and tx.to:
            yield Payment(tx.hash, tx.t, "ETH", tx.sender, tx.to, tx.value)
        for transfer in tx.transfers:
            yield Payment(tx.hash, tx.t, transfer.token, transfer.sender, transfer.recipient, transfer.value)

    def payments_after(self, t: float) -> list[Payment]:
        return [p for tx in self.after(t) for p in self.payments(tx)]


def exact_ip(obs: Observation) -> str | None:
    """The source IP an attacker may join on: None when it is a guess (no Tor control port, so the exit was read
    from check.torproject.org and may be another circuit's). Joining on a guess would link requests by chance."""
    if not obs.source.ip or not obs.source.exact or obs.meta.get("source_method") == "check_api_approximate":
        return None
    return obs.source.ip


def proximity(t_prompt: float, t_tx: float, scale_s: float) -> float:
    """A transaction soon after the prompt is likelier than a late one; never zero, so ties stay ties
    only when the times are equal."""
    return math.exp(-max(0.0, t_tx - t_prompt) / scale_s)


def ranked_claim(attack: Attack, kind: str, target: str, scores: dict[str, float], evidence: str,
                 anonymity_set: int | None = None) -> Claim:
    candidates = [Candidate(value=value, score=round(score, 6)) for value, score in scores.items()]
    candidates.sort(key=lambda c: -c.score)
    return Claim(attack=attack.id, knowledge=attack.knowledge, kind=kind, target=target, candidates=candidates,
                 anonymity_set=anonymity_set if anonymity_set is not None else len(candidates), evidence=evidence)


class Attack:
    """An attack joins what some observers saw with the public chain and claims links.

    id          stable name, e.g. BB-AMOUNT-TIME (never reused)
    knowledge   blackbox: needs only its vantages and the public chain. whitebox: also needs facts
                about ETHPS from identity/data/dossier (cited in `facts`) and values from knowledge.yaml
    vantages    the observers whose records it reads; more than one means they collude
    """

    id: ClassVar[str]
    name: ClassVar[str] = ""  # a few plain words for the page, e.g. "Amount and timing"
    title: ClassVar[str]
    knowledge: ClassVar[KnowledgeLevel]
    vantages: ClassVar[tuple[str, ...]]
    facts: ClassVar[tuple[str, ...]] = ()
    goal: ClassVar[str] = ""  # one line: what linking this attempts
    links: ClassVar[tuple[str, ...]] = ()  # claim kinds it makes: sender, recipient, same_user, tx
    blast: ClassVar[str] = ""  # what the attacker holds if it works (docs/redteam/identity-threat-model.md, R1-R4)
    # Which protection should stop it, and how (keys: privacy_mode, zkapi, ip_hiding). A protection is credited
    # with stopping it only by contrast: the attack came back empty in a lane with the protection on, that lane had
    # what the attack needs, and a lane of the same suite with the protection off was attacked successfully
    # (analyse.credit_suite). Being switched on is never evidence by itself.
    stopped_by: ClassVar[dict[str, str]] = {}
    not_covered: ClassVar[str] = ""  # what none of the three protections covers
    # Whether its claims come from the public chain (it needs the user's payments mined and a chain pull to find
    # them in); attacks that read only observers (a node, request handles) do not.
    needs_chain: ClassVar[bool] = True
    # A demonstration shows what a party *can* read, on data the harness put there itself (e.g. the contacts it
    # saved): its result is shown, never counted as a measurement.
    demonstration: ClassVar[bool] = False

    def run(self, ctx: Context) -> Iterable[Claim]:
        raise NotImplementedError


ATTACKS: Registry[type[Attack]] = Registry("identity attack")
