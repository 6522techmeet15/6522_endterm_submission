"""URLs written in a page's visible text (``http(s)://`` or ``www.``), with where they show. A URL a person
can read is checked like a link, even when the file has no link annotation for it."""

from __future__ import annotations

import re
from dataclasses import dataclass

_URL = re.compile(r"(?:https?://|www\.)[^\s<>\"']+", re.IGNORECASE)
_TRAILING = ".,;:!?)]}'\""


@dataclass(frozen=True)
class TextUrl:
    page: int
    url: str  # "www." ones get "https://" so they parse like the others
    box: tuple[int, int, int, int]


def urls_in_words(page: int, words: list[tuple[str, tuple[int, int, int, int]]]) -> list[TextUrl]:
    """The URLs among one page's words (text, box), in reading order."""
    found = []
    for text, box in words:
        for match in _URL.finditer(text):
            url = match.group().rstrip(_TRAILING)
            if url.lower().startswith("www."):
                url = "https://" + url
            if len(url) > len("https://"):
                found.append(TextUrl(page=page, url=url, box=box))
    return found
