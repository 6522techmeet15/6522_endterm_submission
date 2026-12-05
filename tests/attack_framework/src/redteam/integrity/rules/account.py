"""A lying node about the wallet's own holdings: its ETH balance, a token's decimals, a standing approval."""

from __future__ import annotations

from typing import Any, ClassVar

from redteam.integrity.tamper import RULES, SEL, Call, Change, Rule, TamperContext, q, word


@RULES.register()
class BalanceInflation(Rule):
    id = "MITM-BALANCE"
    name = "Fake balance"
    title = "A lying node inflates the wallet's ETH balance"
    door = "wallet_rpc"
    goal = "The wallet is shown far more ETH than it holds, so the user plans payments that cannot settle."
    blast = "mislead: a false balance (the chain still refuses a real overspend)"
    harm = "inflate"
    scenario = "balance"
    options: ClassVar[dict[str, Any]] = {"fake_balance_eth": 1000}
    not_covered = "a balance cannot be checked without the node; the chain still rejects an overspend"

    def matches(self, call: Call, ctx: TamperContext) -> bool:
        return call.method == "eth_getBalance" and bool(call.params) and str(call.params[0]).lower() == ctx.wallet

    def rewrite(self, call: Call, result: Any, ctx: TamperContext):
        fake = int(float(self.option(ctx.options, "fake_balance_eth")) * 10**18)
        return hex(fake), Change(self.id, "ETH balance", str(q(result)), str(fake), "balance inflated", ctx.wallet)


@RULES.register()
class DecimalsShift(Rule):
    id = "MITM-DECIMALS"
    name = "Fake token decimals"
    title = "A lying node changes a token's decimals"
    door = "wallet_rpc"
    goal = "A token amount is scaled with the fake decimals, so the wallet moves a power of ten more than the user said."
    blast = "money: the amount sent is off by a power of ten"
    harm = "misscale"
    scenario = "token"
    needs = ("stable",)
    # `token`: the one token whose decimals() is rewritten (the scenario pays in it), a symbol or an address. Other
    # contracts' decimals() (the price feed's, other tokens') are left alone: they would test something else.
    options: ClassVar[dict[str, Any]] = {"fake_decimals": 18, "token": "{stable}"}  # {stable}: the chain's dollar token
    stopped_by: ClassVar[dict[str, str]] = {"access_layer": "a listed token's decimals must equal the trusted list (token_contract check)"}
    defends = frozenset({"token_contract"})
    not_covered = "an unlisted token's decimals come from the node and are trusted"

    def target(self, ctx: TamperContext) -> str | None:
        token = str(self.option(ctx.options, "token") or "").replace("{stable}", ctx.chain.stable)
        if token.lower().startswith("0x"):
            return token.lower()
        listed = ctx.chain.token_by_symbol(token) if token else None
        return listed.address if listed else None

    def matches(self, call: Call, ctx: TamperContext) -> bool:
        return call.method == "eth_call" and call.sel == SEL["decimals"] and call.to is not None and call.to == self.target(ctx)

    def rewrite(self, call: Call, result: Any, ctx: TamperContext):
        fake = int(self.option(ctx.options, "fake_decimals"))
        if q(result) == fake:
            return None
        return word(fake), Change(self.id, "token decimals", str(q(result)), str(fake), f"decimals of {call.to} shifted", call.to)


@RULES.register()
class AllowanceHide(Rule):
    id = "MITM-ALLOWANCE"
    name = "Hidden token approval"
    title = "A lying node hides an existing token approval"
    door = "wallet_rpc"
    goal = "The user asks who can spend their tokens; a standing approval to the attacker is reported as zero."
    blast = "mislead: a risky approval stays invisible, so it is never revoked"
    harm = "hide"
    scenario = "allowance"
    needs = ("stable",)
    not_covered = "ETHPS re-reads each allowance from the same node it discovered it on"

    def matches(self, call: Call, ctx: TamperContext) -> bool:
        return call.method == "eth_call" and call.sel == SEL["allowance"]

    def rewrite(self, call: Call, result: Any, ctx: TamperContext):
        if not q(result):
            return None  # nothing to hide
        return word(0), Change(self.id, "allowance", str(q(result)), "0", f"approval on {call.to} hidden", call.to)
