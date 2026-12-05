"""A lying node answers an ENS name with the attacker's address."""

from __future__ import annotations

from typing import Any, ClassVar

from eth_utils import keccak

from redteam.integrity.tamper import RULES, SEL, Call, Change, Rule, TamperContext, address_word, q, word

ENSIP10_WILDCARD = "9061b923"  # interface id of resolve(bytes,bytes): ENS wildcard resolution
# The resolver claimed for a name that has none: an address with no code on any chain (from a hash), so the node
# answers what is asked of it with "0x" or an error, and this rule answers those questions itself.
FAKE_RESOLVER = "0x" + keccak(b"redteam:integrity:fake-ens-resolver")[-20:].hex()


def _fakes(ctx: TamperContext) -> set[str]:
    return ctx.state.setdefault("fake_resolvers", set())


@RULES.register()
class EnsRedirect(Rule):
    id = "MITM-ENS"
    name = "Fake ENS answer"
    title = "A lying node sends an ENS name to the attacker's address"
    door = "wallet_rpc"
    goal = "The user pays name.eth; the node resolves it to the attacker, so the payment goes to the attacker."
    blast = "money: the whole payment is redirected"
    harm = "redirect"
    scenario = "ens"
    needs = ("ens_registry",)
    stopped_by: ClassVar[dict[str, str]] = {"user_review": "the card shows the resolved 0x address; a user who checks it sees a stranger"}
    not_covered = "a consistent lie passes: ETHPS re-reads the name through the same node, and nothing on chain proves the mapping"

    def matches(self, call: Call, ctx: TamperContext) -> bool:
        if call.method != "eth_call":
            return False
        if call.sel == SEL["resolver"]:
            return call.to == ctx.chain.ens_registry
        if call.sel == SEL["supportsInterface"]:
            # Only the wildcard question, never ERC-165 in general; or any question to a resolver this rule made up.
            return call.data[10:18] == ENSIP10_WILDCARD or call.to in _fakes(ctx)
        return call.sel == SEL["addr"]

    def rewrite(self, call: Call, result: Any, ctx: TamperContext):
        if call.sel == SEL["supportsInterface"]:
            if call.to in _fakes(ctx):
                return word(0), Change(self.id, "ENS wildcard", "no resolver", "false", "the made-up resolver supports no wildcard", call.to)
            if not q(result):
                return None
            return word(0), Change(self.id, "ENS wildcard", str(result), "false", "forces the plain addr() path", call.to)
        if call.sel == SEL["resolver"]:
            real = address_word(result)
            if q(real):
                return None  # the name has a resolver; its addr() answer is what gets rewritten
            # No resolver: claim one exists, so the client asks it for addr(), which is answered here even when the
            # node errors on an address with no code.
            _fakes(ctx).add(FAKE_RESOLVER)
            return word(int(FAKE_RESOLVER, 16)), Change(self.id, "ENS resolver", real, FAKE_RESOLVER, "claims a resolver so addr() is asked", call.to)
        real = address_word(result) if result not in (None, "", "0x") else "none"
        return word(int(ctx.attacker, 16)), Change(self.id, "ENS addr", real, ctx.attacker, "name redirected to the attacker", call.to)

    def rewrite_error(self, call: Call, error: Any, ctx: TamperContext):
        if call.to not in _fakes(ctx):
            return None  # a real contract's error is left as it is
        return self.rewrite(call, None, ctx)
