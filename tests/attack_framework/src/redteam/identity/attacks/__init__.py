"""The identity attack catalogue. Black-box attacks always run; white-box ones only with inside knowledge.

Every module in this package is imported (framework.registry.discover), and each attack class in it registers
itself with `@ATTACKS.register()`: adding an attack is adding a decorated class, in a module here. The catalogue
order is the modules' (sorted by name) and, inside one, the order the classes are written in.
"""

from __future__ import annotations

from collections.abc import Callable

from redteam.core.records import Claim
from redteam.framework.registry import discover
from redteam.identity.attacks.base import ATTACKS, Attack, Context

__all__ = ["ATTACKS", "Attack", "Context", "catalogue", "run_attacks"]


def catalogue() -> list[type[Attack]]:
    discover(__name__)
    return list(ATTACKS)


def run_attacks(ctx: Context, knowledge: str = "blackbox", only: set[str] | None = None,
                on_attack: Callable[[type[Attack], str, str], None] | None = None) -> tuple[list[Claim], dict[str, str]]:
    """Every attack the knowledge level allows. Returns the claims, and why any attack did not run: a white-box
    attack in a black-box run, or one that failed ("failed: ..."), so a failure always reaches the report.
    `on_attack(attack, stage, detail)` hears each attack start ("start") and each one that fails ("failed")."""
    claims: list[Claim] = []
    skipped: dict[str, str] = {}
    for attack in catalogue():
        if only and attack.id not in only:
            continue
        if attack.knowledge == "whitebox" and knowledge != "whitebox":
            skipped[attack.id] = "white-box attack in a black-box run"
            continue
        if on_attack is not None:
            on_attack(attack, "start", attack.title)
        try:
            found = list(attack().run(ctx))  # all or nothing: a failed attack's partial claims are not scored
        except Exception as error:  # noqa: BLE001 - one broken attack must not hide the others' results
            skipped[attack.id] = f"failed: {type(error).__name__}: {error}"
            if on_attack is not None:
                on_attack(attack, "failed", skipped[attack.id])
            continue
        claims.extend(found)
    return claims, skipped
