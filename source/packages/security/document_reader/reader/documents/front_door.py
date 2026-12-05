"""Step 1, before anything opens the file: its kind by its first bytes. The type the page sends must
agree, or nothing reads it (routes answer 415); the size cap is checked as the body is read."""

from __future__ import annotations

from typing import Literal

Kind = Literal["pdf", "png", "jpeg"]

#: First bytes of each kind taken. A PDF may have up to 1 KB of junk before its header, as viewers allow.
_SIGNATURES: dict[Kind, bytes] = {"png": b"\x89PNG\r\n\x1a\n", "jpeg": b"\xff\xd8\xff"}
_PDF_HEADER, _PDF_SLACK = b"%PDF-", 1024
#: The page's Content-Type for each kind.
MEDIA_TYPES: dict[str, Kind] = {"application/pdf": "pdf", "image/png": "png", "image/jpeg": "jpeg"}


def kind_of(data: bytes) -> Kind | None:
    """"pdf", "png" or "jpeg" by the file's first bytes; None for anything else."""
    if _PDF_HEADER in data[:_PDF_SLACK + len(_PDF_HEADER)]:
        return "pdf"
    return next((kind for kind, sig in _SIGNATURES.items() if data.startswith(sig)), None)
