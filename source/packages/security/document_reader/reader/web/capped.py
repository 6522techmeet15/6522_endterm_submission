"""A bounded list for a web page's hidden items and links: past the cap, a risky item replaces a stored
benign one, so dropping items never hides a finding."""

from __future__ import annotations

from typing import Any

MAX_ITEMS = 1_000


class Capped:
    def __init__(self) -> None:
        self.items: list[Any] = []
        self.truncated = False
        self._benign: list[int] = []  # indexes of stored non-risky items

    def add(self, item: Any, risky: bool) -> None:
        if len(self.items) < MAX_ITEMS:
            if not risky:
                self._benign.append(len(self.items))
            self.items.append(item)
            return
        self.truncated = True
        if risky and self._benign:
            self.items[self._benign.pop()] = item
