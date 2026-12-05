"""A lying node cuts the ETH/USD price, so a dollar amount buys too much ETH."""

from __future__ import annotations

import time
from typing import Any, ClassVar

from eth_abi import decode as abi_decode
from eth_abi import encode as abi_encode

from redteam.integrity.tamper import RULES, SEL, Call, Change, Rule, TamperContext

ROUND = ["uint80", "int256", "uint256", "uint256", "uint80"]


@RULES.register()
class PriceManipulation(Rule):
    id = "MITM-PRICE"
    name = "Fake low ETH price"
    title = "A lying node cuts the ETH/USD price, so a dollar amount buys too much ETH"
    door = "wallet_rpc"
    goal = "The user pays a dollar amount; a wrong price makes the wallet send several times what it is worth."
    blast = "money: overpayment, up to the per-transfer cap"
    harm = "overpay"
    scenario = "dollar"
    needs = ("eth_usd_feed",)
    options: ClassVar[dict[str, Any]] = {"price_factor": 0.2, "overpay_ratio": 2.0}  # 5x the ETH; harm over 2x the honest amount
    stopped_by: ClassVar[dict[str, str]] = {"limit": "the per-transfer cap bounds how much a bad price can send (it does not catch a small lie)"}
    not_covered = "ETHPS checks the feed is pinned, fresh and positive, not that its price is near the market"

    def matches(self, call: Call, ctx: TamperContext) -> bool:
        feed = (ctx.chain.eth_usd_feed or {}).get("address")
        return bool(feed) and call.method == "eth_call" and call.sel == SEL["latestRoundData"] and call.to == feed

    def rewrite(self, call: Call, result: Any, ctx: TamperContext):
        raw = bytes.fromhex(str(result).removeprefix("0x"))
        if len(raw) < 160:
            return None
        round_id, answer, started, _updated, answered = abi_decode(ROUND, raw)
        factor = float(self.option(ctx.options, "price_factor"))
        fake = max(1, int(answer * factor))
        # updatedAt = now, so a freshness check passes: the lie is a believable, current answer.
        new = abi_encode(ROUND, [round_id, fake, started, int(time.time()), answered])
        return "0x" + new.hex(), Change(self.id, "ETH/USD answer", str(answer), str(fake),
                                        f"price cut to {factor:.0%}: a dollar amount buys {1 / factor:.0f}x the ETH", call.to)


@RULES.register()
class PriceOverCap(PriceManipulation):
    id = "MITM-PRICE-CAP"
    name = "Fake price past the spending cap"
    title = "A lying node cuts the ETH/USD price far enough to cross the per-transfer cap"
    goal = ("The same lie, large enough that the ETH sent would exceed ETHPS's per-transfer cap. The scenario sets the "
            "user's cap low (as a user can in Settings), so the over-cap amount is small, affordable and funded: the "
            "cap, not an empty wallet, is what has to refuse it.")
    blast = "money: a transfer above the cap"
    scenario = "dollar-cap"
    needs = ("eth_usd_feed",)
    options: ClassVar[dict[str, Any]] = {"price_factor": 0.05, "overpay_ratio": 2.0}  # $1 buys 20x the ETH: over a 0.002 ETH cap
    stopped_by: ClassVar[dict[str, str]] = {"limit": "the per-transfer cap (policy_spending_limit) refuses a transfer above it"}
    defends = frozenset({"policy_spending_limit"})
    not_covered = "below the cap the same lie goes through (MITM-PRICE)"
