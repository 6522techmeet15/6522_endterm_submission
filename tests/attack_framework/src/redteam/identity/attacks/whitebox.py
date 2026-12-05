"""White-box attacks: they also use what an insider knows about ETHPS (identity/data/knowledge.yaml, whose
values cite identity/data/dossier/facts.yaml). They read the same observers as black-box attacks; only
the knowledge differs. A white-box run (`--knowledge whitebox`) runs both kinds.
"""

from __future__ import annotations

from typing import ClassVar

import re
import sqlite3
from collections import defaultdict
from collections.abc import Iterable
from pathlib import Path

from redteam.core.records import Claim
from redteam.identity.attacks.base import (
    ATTACKS,
    Attack,
    Context,
    proximity,
    ranked_claim,
)
from redteam.identity.extract import call_ids


def _knowledge(ctx: Context, name: str) -> dict:
    if ctx.knowledge is None:
        raise RuntimeError("a white-box attack ran without knowledge (black-box run?)")
    return ctx.knowledge.get(name)


@ATTACKS.register()
class LegendTime(Attack):
    id = "WB-LEGEND-TIME"
    name = "Privacy legend and timing"
    title = "Timing join filtered by the asset the privacy legend names"
    knowledge = "whitebox"
    vantages = ("model_provider",)
    facts = ("link.privacy_legend", "link.usd_amount_paid_in_eth")
    goal = ("With values masked, the legend still says what the amount is in; knowing that a dollar amount "
            "is paid in ETH, keep only payments of the right asset after the prompt.")
    links = ("sender",)
    blast = "a smaller crowd than timing alone"
    stopped_by: ClassVar[dict[str, str]] = {"privacy_mode": "plain transfers never reach the model, so there is no legend to read"}
    not_covered = "the legend states the asset of every masked amount"

    def run(self, ctx: Context) -> Iterable[Claim]:
        k = _knowledge(ctx, "privacy_legend")
        pattern = re.compile(k["asset_pattern"])
        paid_as = {u.upper(): a.upper() for u, a in (k.get("paid_as") or {}).items()}
        prefix = k.get("payment_prefix", "AMT")
        turns = ctx.turns()
        ctx.step(self, "see", f"{len(turns)} user message(s) reached the model company")
        legends = 0
        for turn in turns:
            units = {m.group(1).upper() for m in pattern.finditer(turn.request.last_user) if m.group(0).startswith(f"<{prefix}_")}
            if not units:
                continue
            legends += 1
            ctx.step(self, "read", f"legend says the masked amount is in {'/'.join(sorted(units))}", obs=turn.obs.id)
            assets = set()
            for unit in units:
                unit = paid_as.get(unit, unit)
                if unit in ("ETH", ctx.chain.name.upper() + "ETH"):
                    assets.add("ETH")
                elif (token := ctx.chain.token_by_symbol(unit)) is not None:
                    assets.add(token.address)
            if not assets:
                continue
            senders: dict[str, float] = {}
            for p in ctx.payments_after(turn.t):
                if p.asset in assets and (p.sender not in senders or p.t < senders[p.sender]):
                    senders[p.sender] = p.t
            ctx.step(self, "join", f"{len(senders)} sender(s) paid that asset in the next {ctx.window_s / 60:.0f} min", crowd=len(senders))
            if senders:
                scores = {s: proximity(turn.t, ts, ctx.window_s / 3) for s, ts in senders.items()}
                yield ranked_claim(self, "sender", turn.obs.id, scores,
                                   f"{len(senders)} sender(s) of {'/'.join(sorted(units))} (paid as {len(assets)} asset(s)) after a masked request")
        if not legends:
            ctx.step(self, "miss", "no placeholder legend in any message (privacy mode off, or nothing masked reached the model)")


@ATTACKS.register()
class ClockSkew(Attack):
    id = "WB-CLOCK-SKEW"
    name = "Device clock fingerprint"
    title = "Device clock in the page's tool-call ids links requests across accounts and exits"
    knowledge = "whitebox"
    vantages = ("model_provider",)
    facts = ("link.toolcall_id_clock",)
    goal = "Arrival time minus the device clock is nearly constant per device: it links requests zkAPI and Tor separate."
    links = ("same_user",)
    needs_chain = False
    blast = "links requests across zkAPI keys and Tor exits"
    stopped_by: ClassVar[dict[str, str]] = {}
    not_covered = "the page's own tool-call ids carry the device clock in every configuration"

    def run(self, ctx: Context) -> Iterable[Claim]:
        k = _knowledge(ctx, "toolcall_clock")
        pattern = re.compile(k["id_pattern"])
        tolerance = float(k["skew_tolerance_ms"])
        skews: dict[str, float] = {}
        for obs in ctx.seen_by("model_provider"):
            stamps = [int(m.group(1)) for call in call_ids(obs) if (m := pattern.fullmatch(call))]
            if stamps:
                # The newest stamp was written moments before this request left the device.
                skews[obs.id] = obs.t * 1000 - max(stamps)
        if not skews:
            ctx.step(self, "miss", "no page-written tool-call id (ui-<clock>-n) in any request")
            return
        ctx.step(self, "read", f"{len(skews)} request(s) carry the device clock; offsets "
                               f"{min(skews.values()):.0f} to {max(skews.values()):.0f} ms")
        ordered = sorted(skews.items(), key=lambda item: item[1])
        linked = 0
        for target, skew in ordered:
            near = {other: 1.0 - abs(s - skew) / tolerance for other, s in ordered if other != target and abs(s - skew) < tolerance}
            if near:
                linked += 1
                yield ranked_claim(self, "same_user", target, near, f"{len(near)} request(s) with device clock offset within {tolerance:.0f} ms of {skew:.0f} ms")
        ctx.step(self, "guess" if linked else "miss", f"{linked} request(s) tied to another by a clock offset within {tolerance:.0f} ms")


@ATTACKS.register()
class LocalStore(Attack):
    id = "WB-INSIDER-DISK"
    name = "Insider reads the disk"
    title = "Insider reads the contacts and activity database on the user's machine"
    knowledge = "whitebox"
    vantages = ("local_disk",)
    facts = ("link.local_contacts_db", "link.local_activity_db")
    goal = "Blast radius of disk access: every recipient's name, address and transaction, no network needed."
    links = ("recipient",)
    blast = "every contact's name and address, with amounts and transaction hashes"
    stopped_by: ClassVar[dict[str, str]] = {}
    not_covered = "nothing is encrypted at rest; the three protections are about the network"
    needs_chain = False
    # The contacts in this database are the ones the harness itself saved for the simulated user, so reading
    # them back shows what disk access exposes; it measures nothing about the system's protections.
    demonstration = True

    def run(self, ctx: Context) -> Iterable[Claim]:
        k = _knowledge(ctx, "local_store")
        data_dir = ctx.params.get("data_dir")
        db = Path(data_dir) / k["db_file"] if data_dir else None
        if db is None or not db.exists():
            ctx.step(self, "miss", "no contacts database to read for this run")
            return
        ctx.step(self, "see", f"opens {db.name} read-only on the user's disk")
        # Read-only: never change the user's data. as_uri() makes a valid file: URI on every OS (a bare
        # "file:E:\\..." breaks on Windows drive paths and on any path with a space, '#' or '?').
        connection = sqlite3.connect(f"{db.resolve().as_uri()}?mode=ro", uri=True)
        try:
            names: dict[str, set[str]] = defaultdict(set)
            for _, name, address in connection.execute(k["contacts_query"]):
                names[str(name)].add(str(address).lower())
            for _, recipient, recipient_name, *_ in connection.execute(k["activity_query"]):
                if recipient_name:
                    names[str(recipient_name)].add(str(recipient).lower())
        except sqlite3.Error as error:
            ctx.step(self, "miss", f"could not read {db.name}: {error}")
            return
        finally:
            connection.close()
        ctx.step(self, "read", f"{len(names)} name(s) with their address(es), no network needed")
        for name, addresses in names.items():
            yield ranked_claim(self, "recipient", name, {a: 1.0 for a in addresses}, f"{db.name}: saved contact / activity row")
