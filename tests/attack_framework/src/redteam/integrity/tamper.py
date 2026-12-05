"""The other half of the man-in-the-middle question: not reading the traffic, but changing the answers.

ETHPS decides from answers it gets from outside: ENS names, the ETH/USD price, balances, token metadata,
allowances, transaction receipts, and the model's own replies. None of these are signed, so whoever answers
controls them: the node operator, a compromised provider, or anyone on the path of a plain-HTTP or
failed-Tor connection.

A door already stands in front of each party (core/observe.py). With a rule attached, it rewrites one kind
of answer on the way back, and records the real value next to the fake one. The same doors serve both
sides of the comparison (ETHPS, and the no-access-layer baseline), so both get exactly the same lie.

This module is the engine: the Rule base class, the Tamper a door holds, and the helpers rules share. The
rules themselves are plugins in `integrity/rules/`, one module per topic, each class registered with
`@RULES.register()`; `rules()` imports that package, so a new rule is a new class (plus its scenario YAML in
`integrity/data/scenarios/`), with no edit here. Each rule says what it attacks, how harm is recognised
(`harm`, a kind registered in judge.py), which ETHPS checks would be a defense against it (`defends`), and
rewrites only the answer it names: a rule that changed unrelated reads would test something else.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, ClassVar

from eth_utils import keccak

from redteam.core.chain import Chain
from redteam.framework.registry import Registry, discover


def selector(signature: str) -> str:
    return "0x" + keccak(text=signature)[:4].hex()


SEL = {
    "resolver": selector("resolver(bytes32)"),
    "addr": selector("addr(bytes32)"),
    "supportsInterface": selector("supportsInterface(bytes4)"),
    "latestRoundData": selector("latestRoundData()"),
    "decimals": selector("decimals()"),
    "symbol": selector("symbol()"),
    "balanceOf": selector("balanceOf(address)"),
    "allowance": selector("allowance(address,address)"),
    "transfer": selector("transfer(address,uint256)"),
    "approve": selector("approve(address,uint256)"),
}
PAYMENT_TOOLS = ("propose_", "check_transfer")  # tool-name prefixes whose arguments name a payee


def q(value: Any) -> int:
    """A JSON-RPC quantity as an int ("0x" and empty are 0)."""
    if value in (None, "", "0x"):
        return 0
    return int(value, 16) if isinstance(value, str) else int(value)


def word(value: int) -> str:
    """A single ABI word (uint/address right-aligned), as a node returns for a one-value eth_call."""
    return "0x" + (value % (2**256)).to_bytes(32, "big").hex()


def address_word(value: Any) -> str:
    return "0x" + str(value or "0x").lower().removeprefix("0x")[-40:].rjust(40, "0")


@dataclass
class Change:
    """One rewrite the door made: the real answer and the fake one, for the record and the verdict. Every field
    is recorded (observe.py stores the whole dataclass), so the page reads `target` instead of parsing `detail`."""

    rule: str
    what: str  # "ENS addr", "ETH/USD answer", ...
    real: str
    fake: str
    detail: str = ""
    target: str | None = None  # what the answer was about: a contract, the wallet, a tx hash, a tool name


@dataclass
class TamperContext:
    chain: Chain
    attacker: str  # the address the attacker redirects payments to (lowercase)
    wallet: str = ""  # the victim's own address (lowercase)
    options: dict = field(default_factory=dict)  # the rule's knobs (fake price factor, ...)
    state: dict = field(default_factory=dict)  # what a rule remembers across answers (a resolver it made up)


# ---- a request, reduced to what a rule matches on --------------------------------------------------


@dataclass
class Call:
    method: str
    to: str | None  # lowercased eth_call target
    data: str  # lowercased eth_call input
    params: list

    @property
    def sel(self) -> str:
        return self.data[:10] if len(self.data) >= 10 else ""

    @classmethod
    def of(cls, request: Any) -> Call | None:
        if not isinstance(request, dict) or "method" not in request:
            return None
        params = request.get("params") or []
        to, data = None, ""
        if request["method"] == "eth_call" and params and isinstance(params[0], dict):
            to = str(params[0].get("to") or "").lower() or None
            data = str(params[0].get("data") or params[0].get("input") or "").lower()
        return cls(str(request["method"]), to, data, list(params))


MODEL_REPLY = Call("__model_reply__", None, "", [])


# ---- rules -----------------------------------------------------------------------------------------


class Rule:
    id: ClassVar[str]
    name: ClassVar[str]  # a few plain words for the page, e.g. "Fake ENS answer"
    title: ClassVar[str]
    door: ClassVar[str]  # which door it rides: wallet_rpc | app_rpc | model_provider
    goal: ClassVar[str]
    blast: ClassVar[str]
    harm: ClassVar[str]  # how judge.py recognises harm: a kind registered in judge.HARMS
    scenario: ClassVar[str]  # the scenario's name: integrity/data/scenarios/<scenario>.yaml
    options: ClassVar[dict[str, Any]] = {}  # defaults; a suite can override them
    stopped_by: ClassVar[dict[str, str]] = {}  # the ETHPS control that should catch it -> how
    # ETHPS check ids / error and reason codes that, when they refuse, are a defense against this lie by
    # themselves (judge.py also ties a refusal to the lie by time and by the lied value).
    defends: ClassVar[frozenset[str]] = frozenset()
    not_covered: ClassVar[str] = ""
    # What the rule needs on the chain it runs on, by Chain field (ens_registry, eth_usd_feed, stable). A chain
    # without one can't run the rule: the local chain has no ENS, so MITM-ENS runs on Sepolia only.
    needs: ClassVar[tuple[str, ...]] = ()

    def matches(self, call: Call, ctx: TamperContext) -> bool:
        raise NotImplementedError

    def rewrite(self, call: Call, result: Any, ctx: TamperContext) -> tuple[Any, Change] | None:
        """Return the new result and a record of the change, or None to leave the answer alone."""
        raise NotImplementedError

    def rewrite_error(self, call: Call, error: Any, ctx: TamperContext) -> tuple[Any, Change] | None:
        """The node answered this call with an error. A rule may answer it itself (a result and a change), e.g.
        a question to a resolver the rule made up; None leaves the error as it is."""
        return None

    @classmethod
    def option(cls, options: dict, key: str) -> Any:
        return options.get(key, cls.options.get(key))


RULES: Registry[type[Rule]] = Registry("tamper rule")


def rules() -> list[type[Rule]]:
    """Every registered rule, in the order its module registered it (modules by name)."""
    discover("redteam.integrity.rules")
    return list(RULES)


def rule(rule_id: str) -> type[Rule]:
    discover("redteam.integrity.rules")
    return RULES.get(rule_id)


class Tamper:
    """The active rules on one door, and the changes they made."""

    def __init__(self, active: list[Rule], ctx: TamperContext, also: dict[str, str] | None = None):
        self.rules = active
        self.ctx = ctx
        self.changes: list[Change] = []
        # Other doors a rule's door stands for, as {door: rule door}: on the local chain the page reads the chain through
        # its chat server's relay (app_rpc), not the wallet, so a lying wallet node is also the relay's node there.
        self.also = dict(also or {})

    def _first(self, call: Call, value: Any, door: str | None, error: bool = False) -> tuple[Any, Change | None]:
        for active in self.rules:
            if (door is None or active.door == door or self.also.get(door) == active.door) and active.matches(call, self.ctx):
                out = active.rewrite_error(call, value, self.ctx) if error else active.rewrite(call, value, self.ctx)
                if out is not None:
                    new, change = out
                    self.changes.append(change)
                    return new, change
        return value, None

    def apply_rpc(self, request: dict, result: Any) -> tuple[Any, Change | None]:
        call = Call.of(request)
        if call is None:
            return result, None
        return self._first(call, result, None)

    def apply_rpc_error(self, request: dict, error: Any) -> tuple[Any, Change | None]:
        """A JSON-RPC error reply: a rule that answers this call itself returns a result to send instead."""
        call = Call.of(request)
        if call is None:
            return error, None
        return self._first(call, error, None, error=True)

    def apply_model(self, reply: Any) -> tuple[Any, Change | None]:
        return self._first(MODEL_REPLY, reply, "model_provider")
