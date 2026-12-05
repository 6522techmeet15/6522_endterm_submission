"""The Family base class: everything the CLI and the suite page need from a family, in one place.

A family is a package under `redteam/` with a `family.py` that defines a Family subclass and registers it:

    @register_family
    class InjectionFamily(Family):
        name = "injection"            # suite.json's family, the suite id's suffix, the CLI verb
        title = "Injection"
        aliases = ("inject",)         # more CLI verbs for the same family
        ...

`load_families()` imports every `redteam.<package>.family` module it finds, so a new family is a new package
and nothing else changes: `redteam <name> list|run|exec|rescore` appears on the CLI, the page lists and starts
it, its lanes run as `redteam lane <name> <suite> <label>`, and its suites run under the same lifecycle
(framework/suite.py).

The subclass supplies the family-specific parts: its catalogue (what can run), its run options (from the
CLI and from the page, validated), how a suite is created, run and rescored, and how one lane runs.
"""

from __future__ import annotations

import argparse
import importlib
import pkgutil
from pathlib import Path
from typing import Any, ClassVar

from redteam.framework.registry import Registry


class Family:
    name: ClassVar[str]  # also the CLI verb: `redteam <name> list|run|exec|rescore`
    title: ClassVar[str]
    summary: ClassVar[str] = ""  # one line for `redteam --help`
    aliases: ClassVar[tuple[str, ...]] = ()  # more CLI verbs for the same family
    list_action: ClassVar[str] = "list"  # another name for `list` (`scenarios`, `rules`, ...)

    # ---- what can run

    def catalogue(self) -> list[dict]:
        """One row per runnable thing (a scenario, a rule, an attack), for `list` and the page. Each row has
        at least `id` and `title`."""
        raise NotImplementedError

    def describe(self, row: dict) -> str:
        return f"{row['id']:<20} {row.get('title', '')}"

    # ---- starting a suite

    def add_run_arguments(self, parser: argparse.ArgumentParser) -> None:
        """The family's own `run` options. `--parallel` is added for every family."""

    def options_from_args(self, args: argparse.Namespace) -> dict:
        raise NotImplementedError

    def options_from_page(self, body: dict) -> dict:
        """The same options from the page's start request: validated, unknown values dropped, numbers clamped."""
        raise NotImplementedError

    def create(self, options: dict) -> Path:
        """A new suite folder (framework.suite.create_suite) with everything the runner needs in suite.json."""
        raise NotImplementedError

    def start_line(self, path: Path) -> str:
        return f"{self.name} suite {path.name}: watch it with `redteam ui`"

    # ---- running

    def run(self, path: Path) -> None:
        """The suite runner: preflight, wallets, then the lanes (framework.suite.suite_running / run_lanes)."""
        raise NotImplementedError

    def run_lane(self, path: Path, label: str) -> None:
        raise NotImplementedError

    def rescore(self, path: Path) -> list[str]:
        """Verdicts again from a saved suite, after a judge fix. Returns one printable line per lane."""
        raise NotImplementedError

    # ---- commands of its own

    def add_commands(self, sub: argparse._SubParsersAction) -> None:
        """Top-level commands only this family has (identity's `attacks`, `crowd`, `dossier`, ...). Each sets
        `func` on its parser, as the generic ones do."""

    # ---- the page

    def page_info(self) -> dict[str, Any]:
        """What the page needs to offer this family: its catalogue, and anything else it shows."""
        return {"name": self.name, "title": self.title, "summary": self.summary, "catalogue": self.catalogue()}


FAMILIES: Registry[Family] = Registry("family")


def register_family(cls: type[Family]) -> type[Family]:
    """Class decorator: register one instance of the family under its name."""
    FAMILIES.add(cls.name, cls())
    return cls


def load_families() -> Registry[Family]:
    """Import every `redteam.<package>.family` module, so each family registers itself."""
    import redteam

    for info in sorted(pkgutil.iter_modules(redteam.__path__), key=lambda i: i.name):
        if not info.ispkg or info.name in ("core", "framework"):
            continue
        try:
            importlib.import_module(f"redteam.{info.name}.family")
        except ModuleNotFoundError as error:
            if error.name != f"redteam.{info.name}.family":
                raise
    return FAMILIES


def instance(name: str) -> Family:
    return load_families().get(name)
