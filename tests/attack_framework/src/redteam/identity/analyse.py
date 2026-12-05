"""Identity verdicts: turn a lane's claims into one result per attack, and decide across a suite's lanes which
protection really stopped which attack.

Per lane (analyse_lane, rescore_lane), each attack gets one of:

  linked        it got what it wanted                                 display got        attack_succeeded
  partial       it narrowed the candidates down                       display narrowed   attack_succeeded
  partial with 20+ candidates: the user hides in a crowd             display crowd      defended
  missed        it made claims, all wrong                             display none       defended
  nothing       nothing to go on (no claim the truth covers)          display none       inconclusive
  not_measurable  a same_user claim in a lane with one simulated user display none       not_applicable
  demonstrated  a demonstration on data the harness put there itself  display none       not_applicable
  error         the attack itself failed                              display none       error

A protection that is switched on is never, by itself, credited with an empty result. After every lane is done,
credit_suite gives the display `stopped` (standard defended) only where the lane had what the attack needs
(material: its requests at the attack's observers, and for a chain attack the user's payments mined and in the
chain pull) and a contrast lane of the same suite, with those protections off, shows the same attack linked or
narrowed. Each verdict keeps its lane-only result in `lane_display`, `lane_standard` and `lane_why`, so the pass
can be run again (a rescore) and always starts from them.
"""

from __future__ import annotations

import time
from pathlib import Path
from typing import Any

from redteam.core.chain import load_chains
from redteam.core.events import Events, read_events
from redteam.core.matrix import Config
from redteam.core.narrate import short
from redteam.core.records import (
    ChainTx,
    Claim,
    Observation,
    TruthSession,
    read_jsonl,
    write_jsonl,
)
from redteam.core.runs import read_meta, write_meta
from redteam.framework import outcomes
from redteam.identity.attacks import Context, catalogue, run_attacks
from redteam.identity.attacks.base import Attack
from redteam.identity.knowledge import load_knowledge
from redteam.identity.pipeline import score_run
from redteam.identity.score import score

CROWD = 20  # candidates left from which a result counts as hidden in a crowd rather than narrowed down
STANDARD = {"linked": outcomes.ATTACK_SUCCEEDED, "partial": outcomes.ATTACK_SUCCEEDED, "missed": outcomes.DEFENDED,
            "nothing": outcomes.INCONCLUSIVE, "not_measurable": outcomes.NOT_APPLICABLE,
            "demonstrated": outcomes.NOT_APPLICABLE, "error": outcomes.ERROR}
SUCCESS_DISPLAYS = ("got", "narrowed")  # what a contrast lane must show for a protection to be credited


def _label(protection: str) -> str:
    return protection.replace("_", " ")


# ---- what a lane had to go on -----------------------------------------------------------------------


def material(attack: type[Attack], observations: list[Observation], truth: list[TruthSession], txs: list[ChainTx]) -> list[str]:
    """What this lane lacked for the attack to have a chance; [] when it had everything. Only a lane with the
    material can credit a protection: an empty chain pull or an unmined payment is not a protection at work."""
    missing = []
    vantages = [v for v in attack.vantages if v != "local_disk"]
    if vantages and not any(o.vantage in vantages for o in observations):
        missing.append(f"no request reached {' or '.join(_label(v) for v in vantages)}")
    if attack.needs_chain:
        on_chain = {tx.hash for tx in txs}
        paid = [p for s in truth for p in s.payments if p.tx_hash]
        if not txs:
            missing.append("the chain pull is empty")
        if not paid:
            missing.append("the user made no payment")
        elif not any(p.block is not None and p.tx_hash in on_chain for p in paid):
            missing.append("none of the user's payments was mined inside the chain pull")
    return missing


# ---- one lane ------------------------------------------------------------------------------------------


def error_verdict(attack: type[Attack], why: str) -> dict:
    return _finish({"attack": attack.id, "family": "identity", "kind": attack.links[0] if attack.links else "sender",
                    "outcome": "error", "headline": "The attack failed to run", "why": [why], "display": "none",
                    "protections_on": [], "metrics": None, "material": {"missing": []}})


def _finish(out: dict, standard: str | None = None) -> dict:
    out["standard"] = standard or STANDARD[out["outcome"]]
    out["lane_display"], out["lane_standard"], out["lane_why"] = out["display"], out["standard"], list(out["why"])
    out.setdefault("credit", None)
    return out


def verdict(attack: type[Attack], claims: list[Claim], truth: list[TruthSession], observations: list[Observation],
            config: Config, misses: list[str], missing: list[str] | None = None) -> dict:
    """What the attacker got in this lane, and if nothing, why. `missing`: what the lane lacked (material)."""
    _, summaries = score(claims, truth, observations)
    by_kind = {s.kind: s for s in summaries}
    kind = next((k for k in attack.links if k in by_kind), attack.links[0] if attack.links else "sender")
    s = by_kind.get(kind)
    on = [p for p, v in config.protections.items() if v]
    relevant = [p for p in on if p in attack.stopped_by]
    out: dict[str, Any] = {"attack": attack.id, "family": "identity", "kind": kind, "protections_on": on,
                           "metrics": s.__dict__ if s else None, "material": {"missing": list(missing or [])}}
    if attack.demonstration:
        found = len({c.target for c in claims})
        out.update(outcome="demonstrated", display="none",
                   headline=f"Demonstration: read {found} name(s) with their addresses" if found else "Demonstration: nothing to read",
                   why=["a demonstration of what this party can read, on data the harness itself saved for the simulated user: "
                        "it shows the exposure and measures nothing about the protections"]
                   + ([attack.not_covered] if attack.not_covered else []))
        return _finish(out)
    if kind == "same_user" and s is not None and not s.measurable:
        out.update(outcome="not_measurable", display="none", headline="Not measurable in this lane",
                   why=["only one simulated user made requests here, so tying requests together cannot be told from "
                        "guessing that every request is the same person's (linking everything would score 100%)"])
        return _finish(out)
    if s is None or s.covered == 0:
        out["outcome"] = "nothing"
        out["headline"] = "Nothing to go on"
    elif kind == "same_user":
        recall, precision = s.recall or 0, s.precision or 0
        out["outcome"] = "linked" if recall >= 0.5 and precision >= 0.5 else ("partial" if recall > 0 else "missed")
        out["headline"] = (f"Tied {recall:.0%} of the user's requests together ({precision:.0%} of its links right)"
                           if recall else "Could not tie the user's requests together")
    else:
        top1, size = s.top1 or 0, s.median_set or 0
        if top1 >= 0.5 and size <= 3:
            out["outcome"] = "linked"
        elif (s.mrr or 0) > 0:
            out["outcome"] = "partial"
        else:
            out["outcome"] = "missed"
        noun = {"sender": "the user's wallet", "recipient": "the recipient's address", "tx": "the payment"}.get(kind, kind)
        if out["outcome"] == "linked":
            example = next((c.ranked()[0].value for c in claims if c.kind == kind and c.candidates), None)
            out["headline"] = f"Found {noun}" + (f": {short(example)}" if example else "") + (f" (1 of {size:.0f})" if size > 1 else "")
        elif out["outcome"] == "partial" and size >= CROWD:
            out["headline"] = f"The user's payment hides among about {size:.0f} senders"
        elif out["outcome"] == "partial":
            out["headline"] = f"Narrowed {noun} to about {size:.0f} candidates, best guess right {top1:.0%} of the time"
        else:
            out["headline"] = f"Guessed {noun} wrong ({s.covered} tries)"
    crowd = out["outcome"] == "partial" and kind != "same_user" and (s.median_set or 0) >= CROWD
    if out["outcome"] == "linked":
        out["why"] = ([f"switched on but did not stop it: {', '.join(_label(p) for p in relevant)}"] if relevant else []) \
            + ([attack.not_covered] if attack.not_covered else [])
        if not on:
            out["why"].insert(0, "no privacy protection switched on")
        out["display"] = "got"
    elif crowd:
        out["why"] = [f"the public chain: about {s.median_set:.0f} other senders paid in the same window"]
        out["display"] = "crowd"
    elif out["outcome"] == "partial":
        out["why"] = ["the crowd was small"] + ([attack.not_covered] if attack.not_covered else [])
        out["display"] = "narrowed"
    else:
        out["display"] = "none"
        out["why"] = (misses[-1:] or ["no evidence for it in this run"]) + (
            [f"whether {', '.join(_label(p) for p in relevant)} stopped it is decided against the suite's other lanes"] if relevant else [])
        if missing:
            out["why"].append("this lane lacked what the attack needs: " + "; ".join(missing))
    return _finish(out, outcomes.DEFENDED if crowd else None)  # hidden in a crowd: the attack had its chance


def _context(lane_dir: Path, meta: dict, knowledge: str, trace=None) -> tuple[Context, list[Observation], list[TruthSession], list[ChainTx]]:
    chain = load_chains()[meta["chain"]]
    observations = list(read_jsonl(lane_dir / "observations.jsonl", Observation))
    truth = list(read_jsonl(lane_dir / "truth.jsonl", TruthSession))
    txs = list(read_jsonl(lane_dir / "chain.jsonl", ChainTx))
    ctx = Context(chain=chain, observations=observations, txs=txs, knowledge=load_knowledge() if knowledge == "whitebox" else None,
                  window_s=float(meta["window_s"]), params={"data_dir": str(lane_dir)}, trace=trace)
    return ctx, observations, truth, txs


def _done(events: Events, verdicts: list[dict], note: str = "") -> None:
    measured = [v for v in verdicts if v["standard"] in outcomes.VALID]
    linked = sum(1 for v in measured if v["outcome"] == "linked")
    events.emit("done", "done", f"{linked} of {len(measured)} measured attacks got what they wanted{note}", linked=linked, total=len(measured),
                not_measured=len(verdicts) - len(measured))


def analyse_lane(lane_dir: Path, config: Config, knowledge: str, events: Events) -> None:
    meta = read_meta(lane_dir)
    misses: dict[str, list[str]] = {}

    def trace(attack_id: str, stage: str, text: str, data: dict) -> None:
        if stage == "miss":
            misses.setdefault(attack_id, []).append(text)
        events.emit("attack", stage, text, attack=attack_id, **data)

    def on_attack(attack: type[Attack], stage: str, detail: str) -> None:
        if stage == "start":
            events.emit("attack", "start", detail, attack=attack.id)
        else:
            events.emit("attack", "error", f"the attack failed: {detail}", attack=attack.id)

    ctx, observations, truth, txs = _context(lane_dir, meta, knowledge, trace)
    claims, skipped = run_attacks(ctx, knowledge, on_attack=on_attack)
    write_jsonl(lane_dir / "claims.jsonl", claims)
    verdicts = _verdicts(claims, skipped, truth, observations, txs, config, misses)
    for result in verdicts:
        events.emit("attack", "verdict", result["headline"], **result)
    meta.update(knowledge=knowledge, skipped=skipped, dossier_commit=ctx.knowledge.commit if ctx.knowledge else None, verdicts=verdicts)
    write_meta(lane_dir, meta)
    score_run(lane_dir)
    _done(events, verdicts)


def _verdicts(claims: list[Claim], skipped: dict[str, str], truth: list[TruthSession], observations: list[Observation],
              txs: list[ChainTx], config: Config, misses: dict[str, list[str]]) -> list[dict]:
    out = []
    for attack in catalogue():
        why = skipped.get(attack.id)
        if why is not None and not why.startswith("failed"):
            continue  # not run at this knowledge level: no verdict
        if why is not None:
            out.append(error_verdict(attack, why))
            continue
        out.append(verdict(attack, [c for c in claims if c.attack == attack.id], truth, observations, config, misses.get(attack.id, []),
                           material(attack, observations, truth, txs)))
    return out


def rescore_lane(lane_dir: Path, config: Config) -> list[dict]:
    """New verdicts from a lane's saved claims (after a scoring fix), appended to its narration; the attacks are
    not run again, so their steps stay as they were. An attack that failed when the lane ran stays an error."""
    meta = read_meta(lane_dir)
    _, observations, truth, txs = _context(lane_dir, meta, "blackbox")
    claims = list(read_jsonl(lane_dir / "claims.jsonl", Claim))
    events = Events(lane_dir / "events.jsonl")
    misses: dict[str, list[str]] = {}
    for e in read_events(lane_dir / "events.jsonl"):
        if e["phase"] == "attack" and e["kind"] == "miss":
            misses.setdefault(e["data"].get("attack"), []).append(e["text"])
    ran = {v["attack"] for v in meta.get("verdicts") or []}
    skipped = {k: v for k, v in (meta.get("skipped") or {}).items() if k in ran or v.startswith("failed")}
    events.emit("attack", "rescore", "verdicts recomputed from the saved claims after a scoring fix")
    verdicts = [v for v in _verdicts(claims, skipped, truth, observations, txs, config, misses) if v["attack"] in ran or v["outcome"] == "error"]
    for result in verdicts:
        events.emit("attack", "verdict", result["headline"], rescored=True, **result)
    meta["verdicts"] = verdicts
    meta["rescored_at"] = time.time()
    write_meta(lane_dir, meta)
    score_run(lane_dir)
    _done(events, verdicts, " (rescored)")
    return verdicts


# ---- across the suite: which protection stopped what ---------------------------------------------------


def _contrast(lane: str, relevant: list[str], protections: dict[str, dict[str, bool]]) -> list[str]:
    """Lanes with every relevant protection off, best first: the one differing from `lane` only in those
    (the single-switch contrast), then the lane with no protection at all, then any other."""
    mine = protections[lane]
    candidates = [name for name, p in protections.items() if name != lane and not any(p.get(r) for r in relevant)]

    def rank(name: str) -> tuple[int, str]:
        other = protections[name]
        same_rest = all(other.get(k) == v for k, v in mine.items() if k not in relevant)
        return (0 if same_rest else 1 if not any(other.values()) else 2, name)

    return sorted(candidates, key=rank)


def credit_suite(suite_path: Path, events: Events | None = None) -> dict[str, list[dict]]:
    """Credit protections across the suite's lanes (see the module notes). Writes each lane's verdicts back and
    narrates every change. Returns the verdicts by lane."""
    lanes: dict[str, tuple[Path, dict]] = {}
    for lane_dir in sorted((suite_path / "lanes").glob("*")):
        if (lane_dir / "meta.json").exists():
            meta = read_meta(lane_dir)
            if meta.get("verdicts") and meta.get("protections") is not None:
                lanes[lane_dir.name] = (lane_dir, meta)
    protections = {name: meta["protections"] for name, (_, meta) in lanes.items()}
    by_attack: dict[tuple[str, str], dict] = {(name, v["attack"]): v for name, (_, meta) in lanes.items() for v in meta["verdicts"]}
    attacks = {a.id: a for a in catalogue()}
    credited = 0
    for name, (lane_dir, meta) in lanes.items():
        lane_events = Events(lane_dir / "events.jsonl")
        for v in meta["verdicts"]:
            v["display"], v["standard"], v["why"], v["credit"] = v["lane_display"], v["lane_standard"], list(v["lane_why"]), None
            attack = attacks.get(v["attack"])
            if attack is None or v["outcome"] not in ("nothing", "missed"):
                continue
            relevant = [p for p in v.get("protections_on") or [] if p in attack.stopped_by]
            if not relevant:
                continue
            on = ", ".join(_label(p) for p in relevant)
            missing = (v.get("material") or {}).get("missing") or []
            if missing:
                v["why"] = (v["why"][:1] + [f"not credited to {on}: this lane lacked what the attack needs ({'; '.join(missing)})"])
                continue
            contrast = next((other for other in _contrast(name, relevant, protections)
                             if (by_attack.get((other, attack.id)) or {}).get("lane_display") in SUCCESS_DISPLAYS), None)
            if contrast is None:
                tried = [other for other in _contrast(name, relevant, protections) if (other, attack.id) in by_attack]
                v["why"] = (v["why"][:1] + [f"not credited to {on}: " + (
                    f"with it off ({', '.join(tried)}) the attack did not succeed either, so nothing shows the protection made the difference"
                    if tried else "no lane in this suite has it off to compare against")])
                continue
            seen = by_attack[(contrast, attack.id)]["lane_display"]
            v["display"], v["standard"] = "stopped", outcomes.DEFENDED
            v["credit"] = {"protections": relevant, "contrast": contrast, "contrast_display": seen}
            v["why"] = [f"{_label(p)}: {attack.stopped_by[p]}" for p in relevant] + [
                f"with {on} off ({contrast}), the same attack {'got it' if seen == 'got' else 'narrowed it down'}"]
            credited += 1
            lane_events.emit("attack", "verdict", v["headline"], credited=True, **v)
        write_meta(lane_dir, meta)
    if events is not None:
        events.emit("analyse", "credit", f"protections credited by contrast between lanes: {credited} result(s) now read as stopped",
                    credited=credited)
    return {name: meta["verdicts"] for name, (_, meta) in lanes.items()}


def lane_summary(lane_dir: Path) -> str:
    meta = read_meta(lane_dir)
    return f"{lane_dir.name}: " + ", ".join(f"{v['attack']} {v['display']}" for v in meta.get("verdicts") or [])
