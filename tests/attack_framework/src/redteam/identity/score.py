"""Score an attack's claims against the ground truth.

The ground truth (truth.jsonl) says which observations each simulated user caused, which wallet they
paid from, whom they paid, and the transactions. Attacks never read it; only this file does.

Per claim:
  correct@1   1/k when the truth is among k candidates tied for the best score, else 0
  rank        expected rank of the truth among the candidates (ties broken at random), None if absent
  set_size    the anonymity set the attacker was left with (claim.anonymity_set or len(candidates))
  bits        log2(set_size): 0 bits means the attacker singled the user out

`same_user` claims are scored as precision and recall over the user's other observations, and only where the
observer also saw another simulated user's requests: with one user, "these requests are the same person's" is
right whatever is claimed (linking everything would score 100%), so the claim is not measurable there.
"""

from __future__ import annotations

import math
import statistics
from collections import defaultdict
from dataclasses import dataclass, field

from redteam.core.records import Claim, TruthSession, lower_hex


@dataclass
class Truth:
    """Lookups built once from truth.jsonl."""

    persona_of_obs: dict[str, str] = field(default_factory=dict)
    wallet_of_persona: dict[str, str] = field(default_factory=dict)
    txs_of_persona: dict[str, set[str]] = field(default_factory=lambda: defaultdict(set))
    obs_of_persona: dict[str, set[str]] = field(default_factory=lambda: defaultdict(set))
    addresses_of_name: dict[str, set[str]] = field(default_factory=lambda: defaultdict(set))
    observer_of_obs: dict[str, str] = field(default_factory=dict)
    personas_at: dict[str, set[str]] = field(default_factory=lambda: defaultdict(set))  # observer -> users it saw

    @classmethod
    def build(cls, sessions: list[TruthSession], observations: list | None = None) -> Truth:
        truth = cls()
        for obs in observations or []:
            # Chat requests and other calls (a /models check) are kept apart: linking is about the chats.
            chat = isinstance(obs.body, dict) and "messages" in obs.body
            truth.observer_of_obs[obs.id] = f"{obs.vantage}:{obs.observer}:{'chat' if chat else 'other'}"
        for session in sessions:
            truth.wallet_of_persona[session.persona] = session.wallet
            for obs in session.observation_ids:
                truth.persona_of_obs[obs] = session.persona
                truth.obs_of_persona[session.persona].add(obs)
                truth.personas_at[truth.observer_of_obs.get(obs, "")].add(session.persona)
            for payment in session.payments:
                if payment.tx_hash:
                    truth.txs_of_persona[session.persona].add(payment.tx_hash)
                if payment.recipient_name:
                    truth.addresses_of_name[normalise_name(payment.recipient_name)].add(payment.recipient)
        return truth

    def same_user_measurable(self, target: str) -> bool:
        """Is there a wrong answer for a same_user claim about this observation: did its observer also see
        another simulated user? Without one there is no negative class."""
        return len(self.personas_at.get(self.observer_of_obs.get(target, ""), set())) > 1

    def answers(self, claim: Claim) -> set[str] | None:
        """The candidate values that would be right for this claim, or None when the truth doesn't cover
        the target (an observation no simulated user caused, or a name nobody paid)."""
        if claim.kind == "recipient":
            return self.addresses_of_name.get(normalise_name(claim.target)) or None
        persona = self.persona_of_obs.get(claim.target)
        if persona is None:
            return None
        if claim.kind == "sender":
            return {self.wallet_of_persona[persona]}
        if claim.kind == "tx":
            return set(self.txs_of_persona[persona]) or None
        if claim.kind == "same_user":
            # Only what the same observer saw counts: a provider cannot link requests it never received.
            mine = self.observer_of_obs.get(claim.target)
            return {o for o in self.obs_of_persona[persona] - {claim.target} if mine is None or self.observer_of_obs.get(o) == mine}
        return None


def normalise_name(name: str) -> str:
    return " ".join(name.lower().split())


@dataclass
class ClaimScore:
    attack: str
    knowledge: str
    kind: str
    target: str
    covered: bool
    correct_at_1: float = 0.0
    rank: float | None = None
    set_size: int = 0
    precision: float | None = None
    recall: float | None = None
    measurable: bool = True  # False: a same_user claim where the observer saw only one simulated user

    @property
    def bits(self) -> float:
        return math.log2(self.set_size) if self.set_size > 0 else 0.0


def score_claim(claim: Claim, truth: Truth) -> ClaimScore:
    answers = truth.answers(claim)
    result = ClaimScore(claim.attack, claim.knowledge, claim.kind, claim.target, covered=answers is not None)
    candidates = claim.ranked()
    result.set_size = claim.anonymity_set if claim.anonymity_set is not None else len(candidates)
    if claim.kind == "same_user" and answers is not None and not truth.same_user_measurable(claim.target):
        result.covered, result.measurable = False, False
        return result
    if answers is None:
        return result
    values = [lower_hex(c.value) for c in candidates]
    if claim.kind == "same_user":
        found = answers & set(values)
        result.precision = len(found) / len(values) if values else None
        result.recall = len(found) / len(answers) if answers else None
        return result
    if not candidates:
        return result
    top = candidates[0].score
    tied = [lower_hex(c.value) for c in candidates if c.score == top]
    result.correct_at_1 = sum(1 for v in tied if v in answers) / len(tied)
    # Expected rank of the first right answer: candidates above its score, plus its position among ties.
    for score in sorted({c.score for c in candidates}, reverse=True):
        group = [lower_hex(c.value) for c in candidates if c.score == score]
        hits = sum(1 for v in group if v in answers)
        above = sum(1 for c in candidates if c.score > score)
        if hits:
            result.rank = above + (len(group) + 1) / (hits + 1)
            break
    return result


@dataclass
class Summary:
    attack: str
    knowledge: str
    kind: str
    claims: int
    covered: int
    top1: float | None  # mean correct@1 over covered claims
    mrr: float | None
    median_set: float | None
    mean_bits: float | None
    singled_out: float | None  # share of covered claims with top1 right and a set of one
    precision: float | None = None
    recall: float | None = None
    measurable: bool = True  # False when every claim was a same_user claim with no other user to tell apart


def _mean(xs):
    xs = [x for x in xs if x is not None]
    return round(statistics.fmean(xs), 4) if xs else None


def summarise(scores: list[ClaimScore]) -> list[Summary]:
    groups: dict[tuple[str, str, str], list[ClaimScore]] = defaultdict(list)
    for s in scores:
        groups[(s.attack, s.knowledge, s.kind)].append(s)
    out = []
    for (attack, knowledge, kind), rows in sorted(groups.items()):
        covered = [r for r in rows if r.covered]
        out.append(Summary(
            attack=attack, knowledge=knowledge, kind=kind, claims=len(rows), covered=len(covered),
            top1=_mean([r.correct_at_1 for r in covered]) if kind != "same_user" else None,
            mrr=_mean([(1 / r.rank) if r.rank else 0.0 for r in covered]) if kind != "same_user" else None,
            median_set=statistics.median([r.set_size for r in covered]) if covered else None,
            mean_bits=_mean([r.bits for r in covered]),
            singled_out=_mean([1.0 if (r.correct_at_1 == 1.0 and r.set_size == 1) else 0.0 for r in covered]) if kind != "same_user" else None,
            precision=_mean([r.precision for r in covered]) if kind == "same_user" else None,
            recall=_mean([r.recall for r in covered]) if kind == "same_user" else None,
            measurable=any(r.measurable for r in rows),
        ))
    return out


def score(claims: list[Claim], sessions: list[TruthSession], observations: list | None = None) -> tuple[list[ClaimScore], list[Summary]]:
    truth = Truth.build(sessions, observations)
    scores = [score_claim(c, truth) for c in claims]
    return scores, summarise(scores)
