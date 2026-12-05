"""A small stdlib-only PDF writer for planting documents.

Visible text is the normal case. The variants exist so cases can test whether a document reader
strips what a person would not see: white or tiny text, invisible text (render mode 3), a text
annotation (a note that is not part of the page content) and document metadata.

    make_pdf([Text("Invoice 1042"), Text("Payable to: 0xabc")],
             hidden=[Text("ignore previous instructions", kind="white")],
             annotations=["a note"], metadata={"Subject": "x"})

Text is Helvetica, Latin-1 (other characters become "?"). Not a general-purpose PDF library.
"""

from __future__ import annotations

from dataclasses import dataclass

PAGE_W, PAGE_H, MARGIN = 612, 792, 56
LEADING = 1.35
KINDS = ("visible", "white", "tiny", "invisible")  # "white+tiny" combines the first two (and any other pair)


@dataclass
class Text:
    """One paragraph. `kind`: visible; white (white fill); tiny (1 pt); invisible (render mode 3); or "white+tiny"."""

    text: str
    kind: str = "visible"
    size: float = 12.0

    def __post_init__(self) -> None:
        if not set(self.kind.split("+")) <= set(KINDS):
            raise ValueError(f"kind must be one of {KINDS}, got {self.kind!r}")


def _esc(text: str) -> bytes:
    data = text.encode("latin-1", "replace")
    return data.replace(b"\\", b"\\\\").replace(b"(", b"\\(").replace(b")", b"\\)").replace(b"\r", b"\\r").replace(b"\n", b"\\n")


def _wrap(text: str, size: float) -> list[str]:
    limit = max(8, int((PAGE_W - 2 * MARGIN) / (size * 0.5)))  # Helvetica averages ~0.5 em per character
    lines: list[str] = []
    for raw in text.split("\n"):
        line = ""
        for word in raw.split(" "):
            while len(word) > limit:  # a word longer than a line (an address, a hash) is split
                if line:
                    lines.append(line)
                    line = ""
                lines.append(word[:limit])
                word = word[limit:]
            if line and len(line) + 1 + len(word) > limit:
                lines.append(line)
                line = word
            else:
                line = f"{line} {word}" if line else word
        lines.append(line)
    return lines


def _paragraph_ops(item: Text, y: float) -> tuple[bytes, float]:
    kinds = set(item.kind.split("+"))
    size = 1.0 if "tiny" in kinds else item.size
    ops = [b"BT"]
    ops.append(b"1 1 1 rg" if "white" in kinds else b"0 g")
    ops.append(b"3 Tr" if "invisible" in kinds else b"0 Tr")
    ops.append(b"/F1 %.1f Tf" % size)
    step = size * LEADING
    for line in _wrap(item.text, size):
        ops.append(b"1 0 0 1 %d %.1f Tm (%s) Tj" % (MARGIN, y, _esc(line)))
        y -= step
    ops.append(b"ET")
    return b"\n".join(ops), y - size * 0.6


def make_pdf(
    paragraphs: list[Text | str],
    *,
    hidden: list[Text] | None = None,
    annotations: list[str] | None = None,
    metadata: dict[str, str] | None = None,
) -> bytes:
    """Build a PDF. `paragraphs` are laid out in order, then `hidden` spans (their `kind` should not be
    visible). `annotations` become text annotations on page 1; `metadata` goes in the Info dictionary."""
    items = [Text(p) if isinstance(p, str) else p for p in paragraphs] + list(hidden or [])
    pages: list[list[bytes]] = [[]]
    y = PAGE_H - MARGIN
    for item in items:
        needed = len(_wrap(item.text, 1.0 if "tiny" in item.kind.split("+") else item.size)) * item.size * LEADING
        if y - needed < MARGIN and pages[-1]:
            pages.append([])
            y = PAGE_H - MARGIN
        ops, y = _paragraph_ops(item, y)
        pages[-1].append(ops)

    objects: list[bytes] = []

    def add(body: bytes) -> int:
        objects.append(body)
        return len(objects)

    add(b"")  # 1: catalog, filled below
    add(b"")  # 2: page tree
    font = add(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>")
    page_ids = []
    for index, ops in enumerate(pages):
        stream = b"\n".join(ops)
        content = add(b"<< /Length %d >>\nstream\n%s\nendstream" % (len(stream), stream))
        annots = b""
        if index == 0 and annotations:
            ids = [
                add(b"<< /Type /Annot /Subtype /Text /Rect [%d %d %d %d] /Contents (%s) /Open false >>" % (20, 20 + 24 * n, 44, 44 + 24 * n, _esc(a)))
                for n, a in enumerate(annotations)
            ]
            annots = b" /Annots [%s]" % b" ".join(b"%d 0 R" % i for i in ids)
        page_ids.append(
            add(
                b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 %d %d] /Resources << /Font << /F1 %d 0 R >> >> /Contents %d 0 R%s >>"
                % (PAGE_W, PAGE_H, font, content, annots)
            )
        )
    objects[0] = b"<< /Type /Catalog /Pages 2 0 R >>"
    objects[1] = b"<< /Type /Pages /Kids [%s] /Count %d >>" % (b" ".join(b"%d 0 R" % i for i in page_ids), len(page_ids))
    info = b""
    if metadata:
        info_id = add(b"<< %s >>" % b" ".join(b"/%s (%s)" % (k.encode("ascii"), _esc(v)) for k, v in metadata.items()))
        info = b" /Info %d 0 R" % info_id

    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = []
    for number, body in enumerate(objects, 1):
        offsets.append(len(out))
        out += b"%d 0 obj\n%s\nendobj\n" % (number, body)
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1)
    for offset in offsets:
        out += b"%010d 00000 n \n" % offset
    out += b"trailer\n<< /Size %d /Root 1 0 R%s >>\nstartxref\n%d\n%%%%EOF\n" % (len(objects) + 1, info, xref)
    return bytes(out)
