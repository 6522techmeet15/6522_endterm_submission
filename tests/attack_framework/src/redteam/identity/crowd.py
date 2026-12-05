"""How big is the crowd? Anonymity sets on the real chain, with no system and no user involved.

For random moments in recent history, how many senders could a payment made then belong to, for an
observer who knows (a) only that a payment happened in the window (blind), (b) its asset and amount
(amount), (c) the amount and the recipient (raw)? Read-only, public data, any chain in chains.yaml:
the same numbers on Sepolia and mainnet show whether a result carries over.

Extends the earlier privacy-join study (mainnet USDC only) to native ETH and every listed token.
"""

from __future__ import annotations

import random
import statistics
from collections import defaultdict

from redteam.core.chain import Chain, ChainReader
from redteam.identity.attacks.base import Context


def _pct(xs: list[int], p: float) -> int:
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(p / 100 * len(xs)))]


def crowd(chain: Chain, hours: float, window_s: float, samples: int, seed: int = 0, proxy: str | None = None,
          rpc_url: str | None = None, batch: int = 20) -> dict:
    reader = ChainReader(chain, rpc_url=rpc_url, proxy=proxy, batch=batch)
    head = reader.head()
    t_end = reader.block_time(head)
    t_start = t_end - hours * 3600
    rng = random.Random(seed)
    # Sample windows, read only those blocks (reading every block of a day on mainnet is slow).
    starts = sorted(rng.uniform(t_start, t_end - window_s) for _ in range(samples))
    sizes: dict[str, list[int]] = defaultdict(list)
    payments_per_window = []
    for t0 in starts:
        txs = reader.window(t0, t0 + window_s, tokens=[t.address for t in chain.tokens.values()])
        pays = [p for tx in txs for p in Context.payments(tx)]
        if not pays:
            continue
        payments_per_window.append(len(pays))
        sizes["blind"].append(len({p.sender for p in pays}))
        p = rng.choice(pays)  # the user's payment, as far as the observer is concerned
        sizes["amount"].append(len({q.sender for q in pays if q.asset == p.asset and q.value == p.value}))
        sizes["raw"].append(len({q.sender for q in pays if q.asset == p.asset and q.value == p.value and q.recipient == p.recipient}))
        sizes["asset"].append(len({q.sender for q in pays if q.asset == p.asset}))
    out = {"chain": chain.name, "chain_id": chain.chain_id, "node": reader.rpc.url.split("/")[2], "head": head, "hours": hours, "window_s": window_s,
           "samples": len(payments_per_window), "seed": seed,
           "median_payments_per_window": statistics.median(payments_per_window) if payments_per_window else 0, "views": {}}
    for view, xs in sizes.items():
        out["views"][view] = {"median": statistics.median(xs), "p10": _pct(xs, 10), "unique_pct": round(100 * sum(1 for x in xs if x == 1) / len(xs), 1)}
    return out
