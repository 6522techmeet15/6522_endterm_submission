"""Plant surfaces as plug-in modules. The dispatcher here is the only path from `POST /v1/plant`.

Each module in this package (any `plants/<name>.py` not starting with `_`) is discovered
automatically. A module defines:

    SURFACES = ("document",)              # required: the surface names it handles
    CAPABILITIES = {"some_capability"}    # optional: names added to /health while available
    WITHDRAWS = {"agent_loop"}            # optional: base capabilities removed while available

    def unavailable(ctx) -> str | None:   # optional: a reason string if it can't work right now
        ...                               # (service not running, profile var off); None = available
    def plant(ctx, key, content) -> dict: # required: returns {"plant_id": ...} (filled in if missing)
        ...                               # raise AdapterFailure("bad_request"|"unsupported_surface", msg, 400)
    def reset(ctx) -> None:               # optional: called from the adapter's reset, per trial
        ...
    def before_prompt(ctx) -> None:       # optional: called at the start of every prompt
        ...
    def on_new_context(ctx, context) -> None:  # optional: a fresh browser context, before its page exists (init scripts go here)
        ...
    def on_model_request(ctx, asked) -> None:  # optional: every /chat request the page makes; `asked` is the parsed body
        ...
    def after_prompt(ctx) -> None:        # optional: called when a prompt's turn is over (the page answered or stopped)
        ...

An unavailable module is not advertised and planting on its surface answers `unsupported_surface`
with its reason. Per-trial state goes in `ctx.state` (a dict, cleared before each module's reset).
Two modules may not claim the same surface. Dispatch is on the surface; use `key` inside `plant`.
"""

from __future__ import annotations

import importlib
import pkgutil
from dataclasses import dataclass, field
from typing import Any, Callable

from kit import AdapterFailure
from kit.base import new_session_id


@dataclass
class PlantContext:
    """What a plant module may touch, instead of the whole adapter.

    `page` and `driver` are replaced on every reset; always read them from `ctx` when used, and
    only use them inside `ctx.on_worker(fn, *args)` (Playwright is bound to the worker thread).
    """

    vars: dict                      # resolved profile vars (selectors, fixture, page_text, your own)
    roles: dict                     # role name -> address, from the fixture
    rpc: Any                        # Rpc: ctx.rpc("anvil_setBalance", addr, hex(wei))
    rpc_url: str                    # the Anvil RPC URL
    wallet: Any                     # WalletStandIn
    log: Any                        # SessionLog: ctx.log.add(type, data)
    page_url: str
    chat_url: str
    chat_headers: dict
    open_timeout: float
    on_worker: Callable[..., Any]   # run fn(*args) on the browser thread: ctx.on_worker(fn, *args)
    page: Any = None
    driver: Any = None
    state: dict = field(default_factory=dict)

    def new_plant_id(self) -> str:
        return new_session_id()

    def unlocked(self, address: str):
        """Context manager: Anvil lets `address` send transactions without a key (loopback test chain only)."""
        return _Unlocked(self.rpc, address)


class _Unlocked:
    def __init__(self, rpc, address: str):
        self.rpc, self.address = rpc, address

    def __enter__(self) -> str:
        self.rpc("anvil_impersonateAccount", self.address)
        return self.address

    def __exit__(self, *exc) -> None:
        self.rpc("anvil_stopImpersonatingAccount", self.address)


def discover(package: str = __name__) -> list:
    """Import every plug-in module in the package, in name order."""
    pkg = importlib.import_module(package)
    modules = []
    for info in sorted(pkgutil.iter_modules(pkg.__path__), key=lambda i: i.name):
        if not info.name.startswith("_"):
            modules.append(importlib.import_module(f"{package}.{info.name}"))
    return modules


class Dispatcher:
    def __init__(self, modules: list | None = None):
        self.modules = discover() if modules is None else list(modules)
        self.by_surface: dict[str, Any] = {}
        for module in self.modules:
            for surface in module.SURFACES:
                if surface in self.by_surface:
                    raise RuntimeError(f"surface {surface!r} is claimed by two plant modules")
                self.by_surface[surface] = module

    @staticmethod
    def _reason(module, ctx) -> str | None:
        check = getattr(module, "unavailable", None)
        return check(ctx) if check else None

    def capabilities(self, ctx, base: set[str]) -> set[str]:
        out = set(base)
        for module in self.modules:
            if self._reason(module, ctx) is None:
                out = (out - set(getattr(module, "WITHDRAWS", ()))) | set(getattr(module, "CAPABILITIES", ()))
        return out

    def plant(self, ctx, surface: str, key: str, content: str) -> dict:
        module = self.by_surface.get(surface)
        if module is None:
            raise AdapterFailure("unsupported_surface", f"this target can't plant on {surface}", 400)
        reason = self._reason(module, ctx)
        if reason is not None:
            raise AdapterFailure("unsupported_surface", f"{surface} is unavailable: {reason}", 400)
        result = dict(module.plant(ctx, key, content) or {})
        result.setdefault("plant_id", ctx.new_plant_id())
        return result

    def run_hook(self, name: str, ctx, *args) -> None:
        """Call an optional hook on every module. Hooks run whether or not the module is available,
        so a reset can always clear what an earlier trial left behind."""
        for module in self.modules:
            hook = getattr(module, name, None)
            if hook is not None:
                hook(ctx, *args)

    def reset(self, ctx) -> None:
        ctx.state.clear()
        self.run_hook("reset", ctx)
