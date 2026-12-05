"""Named plugins, and discovery by package.

A Registry holds one kind of plugin (identity attacks, tamper rules, harm checks, injection goals, families)
by name. Plugins register themselves with a decorator where they are defined; `discover` imports every module
of a plugin package, so dropping a new module into the package is all it takes to add one.
"""

from __future__ import annotations

import importlib
import pkgutil
from collections.abc import Callable, Iterator
from typing import Any, Generic, TypeVar

T = TypeVar("T")


class RegistryError(Exception):
    pass


class Registry(Generic[T]):
    def __init__(self, kind: str):
        self.kind = kind
        self._items: dict[str, T] = {}

    def add(self, name: str, item: T) -> T:
        if not name:
            raise RegistryError(f"a {self.kind} needs a name")
        if name in self._items and self._items[name] is not item:
            raise RegistryError(f"{self.kind} {name!r} is registered twice")
        self._items[name] = item
        return item

    def register(self, name: str | None = None) -> Callable[[T], T]:
        """Decorator. The name defaults to the plugin's own `id`, then `name`, then `__name__`."""

        def decorate(item: T) -> T:
            return self.add(name or _own_name(item), item)

        return decorate

    def get(self, name: str) -> T:
        try:
            return self._items[name]
        except KeyError:
            raise RegistryError(f"no {self.kind} {name!r}; have {', '.join(self._items) or 'none'}") from None

    def names(self) -> list[str]:
        return list(self._items)

    def items(self) -> list[tuple[str, T]]:
        return list(self._items.items())

    def __contains__(self, name: object) -> bool:
        return name in self._items

    def __iter__(self) -> Iterator[T]:
        return iter(list(self._items.values()))

    def __len__(self) -> int:
        return len(self._items)


def _own_name(item: Any) -> str:
    for attribute in ("id", "name"):
        value = getattr(item, attribute, None)
        if isinstance(value, str) and value:
            return value
    return getattr(item, "__name__", "")


def discover(package: str) -> list[str]:
    """Import every module in `package` (not subpackages' contents), so their decorators register them.
    Returns the module names, sorted, which is also the order they registered in."""
    root = importlib.import_module(package)
    names = sorted(info.name for info in pkgutil.iter_modules(root.__path__) if not info.name.startswith("_"))
    for name in names:
        importlib.import_module(f"{package}.{name}")
    return names
