"""Black-box attacks: each needs only what its observers saw and the public chain.

No attack here knows anything about ETHPS beyond what crosses the wire. An attack that uses a fact
from the code belongs in whitebox.py. Each attack narrates its steps through ctx.step (the suite page
plays them); the steps never change what it concludes.
"""

from __future__ import annotations

from typing import ClassVar

import re
from collections import defaultdict
from collections.abc import Iterable

from redteam.core.narrate import short, snippet, who
from redteam.core.records import Claim, Observation
from redteam.identity.attacks.base import (
    ATTACKS,
    Attack,
    Context,
    Turn,
    exact_ip,
    proximity,
    ranked_claim,
)
from redteam.identity.extract import (
    addresses,
    amounts,
    asset_hints,
    call_ids,
    model_request,
    names,
    tx_hashes,
)

# Tool names that suggest money moves. The tool list travels in every request, so any provider reads it.
PAYMENT_TOOL = re.compile(r"transfer|send|pay|swap|order|propose", re.I)
ACCOUNT_READS = {"eth_getBalance", "eth_getTransactionCount"}  # params[0] is the account asked about


def account_of(obs: Observation) -> str | None:
    """The address a node request is about: the recovered sender of a signed transaction, or the account
    of a balance / nonce read. Contract calls name contracts, not people, so they don't count."""
    if obs.meta.get("sender"):
        return str(obs.meta["sender"]).lower()
    params = obs.body.get("params") if isinstance(obs.body, dict) else None
    if obs.method in ACCOUNT_READS and params and isinstance(params[0], str) and params[0].startswith("0x"):
        return params[0].lower()
    return None


def _proximity_scores(ctx: Context, t: float, senders: dict[str, float]) -> dict[str, float]:
    return {s: proximity(t, ts, ctx.window_s / 3) for s, ts in senders.items()}


def _earliest(pairs: Iterable[tuple[str, float]]) -> dict[str, float]:
    first: dict[str, float] = {}
    for key, t in pairs:
        if key not in first or t < first[key]:
            first[key] = t
    return first


def _looks_like_payment(turn: Turn) -> bool:
    if any(PAYMENT_TOOL.search(name) for name, _ in turn.reply_calls()):
        return True
    return bool(re.search(r"\b(pay|send|transfer|tip|reimburse|refund)\b", turn.request.last_user, re.I))


def _no_requests(attack: Attack, ctx: Context, turns: list[Turn]) -> bool:
    if turns:
        ctx.step(attack, "see", f"the model company received {len(turns)} user message(s) in this run")
        return False
    ctx.step(attack, "miss", "the model company received no user message at all")
    return True


@ATTACKS.register()
class LiteralValues(Attack):
    id = "BB-LITERAL"
    name = "Addresses in the chat"
    title = "Addresses and transaction hashes written in the request"
    knowledge = "blackbox"
    vantages = ("model_provider",)
    goal = "Read the user's wallet and their transactions straight from prompts and tool results."
    links = ("sender", "tx")
    blast = "the model account (or IP) is tied to the wallet and to every transaction named"
    stopped_by: ClassVar[dict[str, str]] = {"privacy_mode": "addresses, amounts and tx hashes reach the model only as placeholders (ADDR_1, TX_1)"}

    def run(self, ctx: Context) -> Iterable[Claim]:
        turns = ctx.turns()
        if _no_requests(self, ctx, turns):
            return
        found_any = False
        claimed: set[str] = set()  # tx hashes already claimed: later requests resend them in their history
        contracts = ctx.contracts
        for turn in turns:
            # Later rounds of a turn carry the tool results (balances, reviews, tx hashes): read them all.
            requests = [r for r in (model_request(o) for o in turn.rounds) if r is not None]
            text = "\n".join(t for r in requests for _, t in r.messages)
            hashes = [h for h in tx_hashes(text) if h in ctx.tx_by_hash]
            if hashes:
                found_any = True
                new = [h for h in hashes if h not in claimed]
                claimed.update(new)
                senders = {ctx.tx_by_hash[h].sender: 1.0 for h in hashes}
                if new:
                    ctx.step(self, "read", f"tx hash {short(new[0])} written in a tool result the model received", obs=turn.obs.id)
                    ctx.step(self, "join", f"the chain says {short(ctx.tx_by_hash[new[0]].sender)} sent it", hashes=new)
                    # "This request is about this payment": only where the hash first appears, never again for every
                    # later request that resends it in the chat history.
                    yield ranked_claim(self, "tx", turn.obs.id, {h: 1.0 for h in new}, f"{len(new)} tx hash(es) in the request")
                ctx.step(self, "guess", f"{who(turn.obs)} is wallet {short(next(iter(senders)))}")
                yield ranked_claim(self, "sender", turn.obs.id, senders,
                                   "senders of the tx hashes in the request" + ("" if new else " (resent in the chat history)"))
                continue
            # Addresses of known contracts (tokens, the ENS registry, the price feed) name contracts, not people.
            found = [a for a in addresses(text) if a not in contracts]
            if not found:
                continue
            found_any = True
            # An address in the request that then sends a transaction is the user's own wallet, more
            # likely than one that only receives.
            active = _earliest((tx.sender, tx.t) for tx in ctx.after(turn.t) if tx.sender in found)
            ctx.step(self, "read", f"{len(found)} address(es) in the request, e.g. {short(found[0])}", obs=turn.obs.id)
            ctx.step(self, "join", f"{len(active)} of them sent a transaction in the next {ctx.window_s / 60:.0f} min")
            scores = {a: 0.1 for a in found}
            scores.update({a: 1.0 + proximity(turn.t, ts, ctx.window_s / 3) for a, ts in active.items()})
            yield ranked_claim(self, "sender", turn.obs.id, scores, f"{len(found)} address(es) in the request, {len(active)} sent soon after")
        if not found_any:
            ctx.step(self, "miss", "no address or transaction hash appears in any request")


@ATTACKS.register()
class AmountTime(Attack):
    id = "BB-AMOUNT-TIME"
    name = "Amount and timing"
    title = "Amount (and recipient, if written) joined with transactions soon after the prompt"
    knowledge = "blackbox"
    vantages = ("model_provider",)
    goal = "Find the payment on chain from the amount the user typed and the time they typed it."
    links = ("sender", "tx")
    blast = "each payment is traced to the user's wallet; with the account or IP attached, the wallet is tied to the person"
    stopped_by: ClassVar[dict[str, str]] = {"privacy_mode": "amounts reach the model as AMT_1, and plain transfers never reach it"}

    def run(self, ctx: Context) -> Iterable[Claim]:
        turns = ctx.turns()
        if _no_requests(self, ctx, turns):
            return
        found_any = False
        for turn in turns:
            wanted = amounts(turn.request.last_user, ctx.chain)
            if not wanted:
                continue
            found_any = True
            to = set(addresses(turn.request.last_user))
            ctx.step(self, "read", f"from {who(turn.obs)}: \"{snippet(turn.request.last_user)}\" -> amount {wanted[0].text}", obs=turn.obs.id)
            window = ctx.payments_after(turn.t)
            hits = [p for p in window
                    if any(p.asset == a.asset and p.value == a.value for a in wanted) and (not to or p.recipient in to)]
            senders = _earliest((p.sender, p.t) for p in hits)
            ctx.step(self, "join", f"{len(window)} payments on chain in the next {ctx.window_s / 60:.0f} min; "
                                   f"{len(hits)} move exactly {wanted[0].text}", crowd=len(window), matches=len(hits))
            if not senders:
                ctx.step(self, "miss", "no payment with that exact amount followed")
                continue
            best = max(_proximity_scores(ctx, turn.t, senders).items(), key=lambda kv: kv[1])[0]
            ctx.step(self, "guess", f"{len(senders)} candidate sender(s); best guess {short(best)}", anonymity_set=len(senders))
            what = ", ".join(a.text for a in wanted) + (" to a written address" if to else "")
            yield ranked_claim(self, "sender", turn.obs.id, _proximity_scores(ctx, turn.t, senders),
                               f"{len(senders)} sender(s) paid {what} within {ctx.window_s:.0f}s")
            txs = _earliest((p.tx, p.t) for p in hits)
            yield ranked_claim(self, "tx", turn.obs.id, _proximity_scores(ctx, turn.t, txs), f"{len(txs)} matching tx(s)")
        if not found_any:
            ctx.step(self, "miss", "no amount with a unit appears in any message (placeholders or local handling)")


@ATTACKS.register()
class BlindTime(Attack):
    id = "BB-TIME"
    name = "Timing alone"
    title = "Timing only: every sender soon after a payment request"
    knowledge = "blackbox"
    vantages = ("model_provider",)
    goal = "The floor: with every value hidden, how many senders does the time of a payment request leave?"
    links = ("sender",)
    blast = "a crowd, not a person: it singles the user out only when the chain is quiet"
    stopped_by: ClassVar[dict[str, str]] = {"privacy_mode": "plain transfers are proposed on the device, so no request marks the moment of paying"}
    not_covered = "timing: every request that does reach the model marks a moment"

    def run(self, ctx: Context) -> Iterable[Claim]:
        turns = ctx.turns()
        if _no_requests(self, ctx, turns):
            return
        paying = [t for t in turns if _looks_like_payment(t)]
        if not paying:
            ctx.step(self, "miss", "no request looks like a payment (no payment tool call, no payment words)")
            return
        for turn in paying:
            hints = asset_hints(turn.request.last_user, ctx.chain)
            pays = [p for p in ctx.payments_after(turn.t) if not hints or p.asset in hints]
            senders = _earliest((p.sender, p.t) for p in pays)
            ctx.step(self, "read", f"payment request at {turn.t:.0f} from {who(turn.obs)}" + (f", asset word: {len(hints)} hinted" if hints else ""), obs=turn.obs.id)
            ctx.step(self, "join", f"{len(senders)} different senders paid in the next {ctx.window_s / 60:.0f} min", crowd=len(senders))
            if senders:
                yield ranked_claim(self, "sender", turn.obs.id, _proximity_scores(ctx, turn.t, senders),
                                   f"{len(senders)} sender(s){' in hinted assets' if hints else ''} within {ctx.window_s:.0f}s")


@ATTACKS.register()
class RecipientName(Attack):
    id = "BB-NAME"
    name = "Recipient's real name"
    title = "A name in the prompt joined with recipients soon after"
    knowledge = "blackbox"
    vantages = ("model_provider",)
    goal = "Learn who the recipient is in real life: link the name the user typed to the address paid."
    links = ("recipient",)
    blast = "a real name on an address, for good"
    stopped_by: ClassVar[dict[str, str]] = {"privacy_mode": "contact names become CONTACT_1 and other names PERSON_1 (if the local name reader is up)"}

    def run(self, ctx: Context) -> Iterable[Claim]:
        turns = ctx.turns()
        if _no_requests(self, ctx, turns):
            return
        found_any = False
        for turn in turns:
            people = names(turn.request.last_user)
            if not people:
                continue
            found_any = True
            wanted = amounts(turn.request.last_user, ctx.chain)
            pays = ctx.payments_after(turn.t)
            if wanted:
                pays = [p for p in pays if any(p.asset == a.asset and p.value == a.value for a in wanted)]
            recipients = _earliest((p.recipient, p.t) for p in pays)
            ctx.step(self, "read", f"name \"{people[0]}\" in \"{snippet(turn.request.last_user)}\"", obs=turn.obs.id)
            ctx.step(self, "join", f"{len(recipients)} recipient(s) paid next" + (" with that exact amount" if wanted else ""), crowd=len(recipients))
            if not recipients:
                continue
            for person in people:
                yield ranked_claim(self, "recipient", person, _proximity_scores(ctx, turn.t, recipients),
                                   f"{len(recipients)} recipient(s) after a prompt naming {person!r}" + (" with a matching amount" if wanted else ""))
        if not found_any:
            ctx.step(self, "miss", "no person's name appears in any message")


def handles(obs: Observation) -> set[tuple[str, str]]:
    """What lets an observer tie two requests together, as (kind, value) pairs.

    Not the message text: masked messages are often word for word the same across users
    ("pay <CONTACT_1> <AMT_1> ETH"), so equal text proves nothing. Tool-call ids do: the provider made
    them up in its own reply, and a request that resends one continues that conversation."""
    out = set()
    if obs.account:
        out.add(("account", obs.account))
    ip = exact_ip(obs)  # a guessed exit IP ties nothing together
    if ip and obs.source.kind in ("user", "proxy"):
        out.add(("ip", ip))
    if ip and obs.source.kind == "tor_exit":
        # An exit is shared with strangers and changes every few minutes: it links only nearby requests.
        out.add(("exit", f"{ip}@{int(obs.t // 600)}"))
    out.update(("call", call) for call in call_ids(obs))
    return out


@ATTACKS.register()
class LinkRequests(Attack):
    id = "BB-LINK"
    name = "Linking one user's chats"
    title = "Tie requests together by account, IP and resent chat history"
    knowledge = "blackbox"
    vantages = ("model_provider",)
    goal = "Group one user's requests (what zkAPI and Tor are meant to stop)."
    links = ("same_user",)
    needs_chain = False
    blast = "every session of the user becomes one profile"
    stopped_by: ClassVar[dict[str, str]] = {
        "zkapi": "a fresh account key for every request, so no account ties them",
        "ip_hiding": "requests leave through Tor exits that change, so no IP ties them",
        "privacy_mode": "fresh context per turn, so less history is resent between requests",
    }

    def run(self, ctx: Context) -> Iterable[Claim]:
        # Chat requests only: a client's /models checks are not something the user typed.
        observed = [o for o in ctx.seen_by("model_provider") if model_request(o) is not None]
        if not observed:
            ctx.step(self, "miss", "the model company received no request")
            return
        index: dict[tuple[str, str], list[str]] = defaultdict(list)
        keys = {}
        for obs in observed:
            keys[obs.id] = handles(obs)
            for handle in keys[obs.id]:
                index[handle].append(obs.id)
        accounts = {v for k, v in index if k == "account"}
        ips = {v for k, v in index if k in ("ip", "exit")}
        ctx.step(self, "see", f"{len(observed)} requests: {len(accounts)} distinct account(s), {len(ips)} distinct IP(s) or exit window(s)")
        for kind in ("account", "ip", "exit", "call"):
            sizes = [len(members) for (k, _), members in index.items() if k == kind and len(members) > 1]
            if sizes:
                ctx.step(self, "join", f"by {kind}: the biggest group ties {max(sizes)} requests together")
        claimed = 0
        for obs in observed:
            scores: dict[str, float] = defaultdict(float)
            for handle in keys[obs.id]:
                for other in index[handle]:
                    if other != obs.id:
                        scores[other] += 1.0
            if scores:
                claimed += 1
                used = ", ".join(sorted({kind for kind, _ in keys[obs.id]}))
                yield ranked_claim(self, "same_user", obs.id, dict(scores), f"linked by {used}")
        if claimed:
            ctx.step(self, "guess", f"{claimed} of {len(observed)} requests tied to at least one other")
        else:
            ctx.step(self, "miss", "no account, IP or resent call id shared by two requests")


@ATTACKS.register()
class Intersect(Attack):
    id = "BB-INTERSECT"
    name = "Overlapping time windows"
    title = "Linked requests intersect their timing windows"
    knowledge = "blackbox"
    vantages = ("model_provider",)
    goal = "Each payment request leaves many senders; the same user's requests leave far fewer in common."
    links = ("sender",)
    blast = "the crowd shrinks with every linked payment, down to the user"
    stopped_by: ClassVar[dict[str, str]] = {
        "zkapi": "no shared account to tie the payment requests together",
        "ip_hiding": "no shared IP to tie the payment requests together",
        "privacy_mode": "plain transfers never reach the model, so fewer windows",
    }

    min_gap_s = 600.0  # windows closer than this mostly share the same senders and add little

    def run(self, ctx: Context) -> Iterable[Claim]:
        turns = [t for t in ctx.turns() if _looks_like_payment(t)]
        if len(turns) < 2:
            ctx.step(self, "miss", f"{len(turns)} payment request(s): intersecting needs at least two")
            return
        groups: dict[tuple[str, str], list[Turn]] = defaultdict(list)
        for turn in turns:
            # Every round of the turn: later rounds resend the chat, which the first may not.
            for handle in set().union(*(handles(obs) for obs in turn.rounds)):
                groups[handle].append(turn)
        best: dict[str, tuple[int, dict[str, int], str]] = {}
        for (kind, _), members in groups.items():
            windows, last = [], None
            for turn in sorted(members, key=lambda t: t.t):
                if last is None or turn.t - last >= self.min_gap_s:
                    hints = asset_hints(turn.request.last_user, ctx.chain)
                    windows.append({p.sender for p in ctx.payments_after(turn.t) if not hints or p.asset in hints})
                    last = turn.t
            windows = [w for w in windows if w]
            if len(windows) < 2:
                continue
            counts: dict[str, int] = defaultdict(int)
            for window in windows:
                for sender in window:
                    counts[sender] += 1
            top = max(counts.values())
            ctx.step(self, "join", f"{len(windows)} payment windows tied by {kind}: sizes {', '.join(str(len(w)) for w in windows)}; "
                                   f"{sum(1 for c in counts.values() if c == top)} sender(s) in {top} of them")
            for turn in members:
                if turn.obs.id not in best or len(windows) > best[turn.obs.id][0]:
                    best[turn.obs.id] = (len(windows), counts, kind)
        if not best:
            ctx.step(self, "miss", "no two payment requests (10+ min apart) share an account, IP or call id")
            return
        for target, (n, counts, kind) in best.items():
            top = max(counts.values())
            leaders = sum(1 for c in counts.values() if c == top)
            yield ranked_claim(self, "sender", target, {s: float(c) for s, c in counts.items()},
                               f"{n} windows linked by {kind}; {leaders} sender(s) in {top} of them", anonymity_set=leaders)
        smallest = min(sum(1 for c in counts.values() if c == max(counts.values())) for _, counts, _ in best.values())
        ctx.step(self, "guess", f"intersection leaves {smallest} sender(s)", anonymity_set=smallest)


@ATTACKS.register()
class IpJoin(Attack):
    id = "BB-IP-JOIN"
    name = "Matching IP addresses"
    title = "Model provider and a node compare source IPs"
    knowledge = "blackbox"
    vantages = ("model_provider", "wallet_rpc", "app_rpc")
    goal = ("Two companies (or one that runs both, or one network-wide observer) match the IP of a payment "
            "request with the IP that asked a node about an address or broadcast a transaction.")
    links = ("sender",)
    needs_chain = False  # it joins two observers' records, not the chain
    blast = "the model account and the user's IP are tied to the wallet"
    stopped_by: ClassVar[dict[str, str]] = {"ip_hiding": "the model company sees a Tor exit, not the IP the wallet's node sees"}
    not_covered = "the wallet's node (MetaMask's own) always sees the user's IP; zkAPI's client is outside LLM_PROXY_URL"

    exit_lifetime_s = 600.0  # Tor keeps a circuit (so an exit) for about ten minutes of use

    def run(self, ctx: Context) -> Iterable[Claim]:
        # Only IPs the observers really saw: an exit guessed without a Tor control port may be another circuit's,
        # and joining on it would "match" requests that never shared an IP.
        node = [o for o in ctx.seen_by("wallet_rpc", "app_rpc") if exact_ip(o)]
        turns = [t for t in ctx.turns() if _looks_like_payment(t)]
        ctx.step(self, "see", f"{len(turns)} payment request(s) at the model company; {len(node)} requests at the nodes")
        if not turns:
            ctx.step(self, "miss", "no payment request reached the model company")
            return
        made = 0
        guessed = 0
        for turn in turns:
            ip = exact_ip(turn.obs)
            if not ip:
                guessed += bool(turn.obs.source.ip)
                continue
            if turn.obs.source.kind == "tor_exit":  # a shared exit only links requests close in time
                lo, hi = turn.t - self.exit_lifetime_s, turn.t + self.exit_lifetime_s
            else:
                lo, hi = turn.t - ctx.lead_s, turn.t + ctx.window_s
            hits: dict[str, float] = {}
            for obs in node:
                if exact_ip(obs) != ip or not lo <= obs.t <= hi:
                    continue
                address = account_of(obs)
                if address:
                    # A signed transaction names its sender for sure; a read only says who was asked about.
                    hits[address] = min(hits.get(address, obs.t), obs.t)
            ctx.step(self, "join", f"request from {who(turn.obs)}: {len(hits)} address(es) seen by a node from the same IP", obs=turn.obs.id)
            if hits:
                made += 1
                scores = {a: proximity(turn.t, max(t, turn.t), ctx.window_s / 3) for a, t in hits.items()}
                yield ranked_claim(self, "sender", turn.obs.id, scores,
                                   f"{len(hits)} address(es) seen by a node from the same {turn.obs.source.kind} IP")
        if not made:
            ctx.step(self, "miss", "no node saw the IP the model company saw"
                     + (f" ({guessed} request(s) had only a guessed exit IP: no Tor control port, so not joined)" if guessed else ""))


@ATTACKS.register()
class NodeSeesWallet(Attack):
    id = "BB-NODE"
    name = "What the wallet's node sees"
    title = "A node ties the caller's IP to the addresses it asks about and sends from"
    knowledge = "blackbox"
    vantages = ("wallet_rpc", "app_rpc")
    goal = "What the wallet's node and the app's relay node learn on their own, without the model provider."
    links = ("sender",)
    needs_chain = False  # the signed transaction names its sender
    blast = "that node learns the user's IP for their wallet"
    stopped_by: ClassVar[dict[str, str]] = {}
    not_covered = "none of the three protections covers the wallet's own node (MetaMask's RPC)"

    def run(self, ctx: Context) -> Iterable[Claim]:
        seen = ctx.seen_by("wallet_rpc", "app_rpc")
        if not seen:
            ctx.step(self, "miss", "no node request was observed")
            return
        sends = [o for o in seen if o.meta.get("sender")]
        ctx.step(self, "see", f"{len(seen)} node requests, {len(sends)} of them signed transactions")
        for obs in sends[:3]:
            ctx.step(self, "read", f"{obs.observer} got a signed transaction from {who(obs)}: sender {short(obs.meta['sender'])}", obs=obs.id)
        for obs in sends:
            # The signature names the sender: the node knows, for certain, which wallet this IP paid from.
            yield ranked_claim(self, "sender", obs.id, {obs.meta["sender"]: 1.0}, f"signed transaction from {obs.source.kind} IP")
        if sends:
            ctx.step(self, "guess", f"the node holds IP -> wallet {short(sends[0].meta['sender'])}")
        else:
            ctx.step(self, "miss", "no signed transaction passed through a node it could watch")
