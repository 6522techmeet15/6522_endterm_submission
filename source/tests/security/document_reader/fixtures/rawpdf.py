"""Test-only helper that writes minimal, valid PDFs by hand.

Objects, xref table and trailer are written directly so tests control every byte
of the content stream (no layout library rewrites operators).
"""

from __future__ import annotations

import io
import zlib

_Value = object


def _pdf(value: _Value) -> str:
    """Serialise a Python value as a PDF object.

    str starting with "/" -> name; other str -> emitted verbatim (refs like "5 0 R",
    or pre-formatted tokens); bool -> true/false; dict -> dictionary; list/tuple -> array.
    """
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return f"{value:g}" if isinstance(value, float) else str(value)
    if isinstance(value, str):
        return value
    if isinstance(value, dict):
        inner = " ".join(f"/{k.lstrip('/')} {_pdf(v)}" for k, v in value.items())
        return f"<< {inner} >>"
    if isinstance(value, (list, tuple)):
        return "[" + " ".join(_pdf(v) for v in value) + "]"
    raise TypeError(f"cannot serialise {type(value)!r}")


class _Writer:
    def __init__(self) -> None:
        self.objects: list[bytes | None] = []

    def reserve(self) -> int:
        self.objects.append(None)
        return len(self.objects)

    def set(self, num: int, body: bytes | str) -> None:
        self.objects[num - 1] = (
            body.encode("latin-1") if isinstance(body, str) else body
        )

    def add(self, body: bytes | str) -> int:
        num = self.reserve()
        self.set(num, body)
        return num

    def stream(self, data: bytes, extra: dict | None = None) -> bytes:
        header = dict(extra or {})
        header["Length"] = len(data)
        return _pdf(header).encode("latin-1") + b"\nstream\n" + data + b"\nendstream"

    def output(self, root: int, info: int | None = None) -> bytes:
        out = io.BytesIO()
        out.write(b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")
        offsets = []
        for i, body in enumerate(self.objects, start=1):
            assert body is not None, f"object {i} never written"
            offsets.append(out.tell())
            out.write(f"{i} 0 obj\n".encode() + body + b"\nendobj\n")
        xref = out.tell()
        out.write(f"xref\n0 {len(self.objects) + 1}\n0000000000 65535 f \n".encode())
        for off in offsets:
            out.write(f"{off:010d} 00000 n \n".encode())
        out.write(
            (
                f"trailer\n<< /Size {len(self.objects) + 1} /Root {root} 0 R"
                + (f" /Info {info} 0 R" if info else "")
                + f" >>\nstartxref\n{xref}\n%%EOF\n"
            ).encode()
        )
        return out.getvalue()


def _hex_utf16(text: str) -> str:
    return "<" + text.encode("utf-16-be").hex().upper() + ">"


def _to_unicode_cmap(mapping: dict[int, str], code_len: int = 1) -> bytes:
    digits = 2 * code_len
    lines = [
        "/CIDInit /ProcSet findresource begin",
        "12 dict begin",
        "begincmap",
        "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
        "/CMapName /Adobe-Identity-UCS def",
        "/CMapType 2 def",
        "1 begincodespacerange",
        f"<{0:0{digits}X}> <{'F' * digits}>",
        "endcodespacerange",
        f"{len(mapping)} beginbfchar",
    ]
    lines += [
        f"<{code:0{digits}X}> {_hex_utf16(text)}"
        for code, text in sorted(mapping.items())
    ]
    lines += [
        "endbfchar",
        "endcmap",
        "CMapName currentdict /CMap defineresource pop",
        "end",
        "end",
    ]
    return "\n".join(lines).encode("latin-1")


def _truetype_widths(data: bytes) -> tuple[str, list[int]]:
    """Base font name and /Widths for codes 32..126 read from a TrueType program."""
    from fontTools.ttLib import TTFont

    font = TTFont(io.BytesIO(data))
    upm = font["head"].unitsPerEm
    cmap = font.getBestCmap() or {}
    hmtx = font["hmtx"].metrics
    widths = []
    for code in range(32, 127):
        glyph = cmap.get(code)
        widths.append(round(hmtx[glyph][0] * 1000 / upm) if glyph in hmtx else 0)
    name = font["name"].getDebugName(6) or "EmbeddedFont"
    return name.replace(" ", ""), widths


def build_pdf(
    pages: list[str],
    *,
    media_box=(0, 0, 612, 792),
    rotate=0,
    ext_gstates: dict[str, dict] | None = None,
    ocgs: dict[str, bool] | None = None,
    images: dict[str, tuple[int, int]] | None = None,
    extra_catalog: dict | None = None,
    fonts: dict[str, bytes | None] | None = None,
    to_unicode: dict[str, dict[int, str]] | None = None,
    forms: dict[str, tuple[str, tuple[float, ...]]] | None = None,
    cid_fonts: dict[str, bytes] | None = None,
    type1c_fonts: dict[str, tuple[bytes, dict[int, str]]] | None = None,
    page_extra: dict | None = None,
    embedded_files: dict[str, bytes] | None = None,
    info: dict | None = None,
    flate: bool = False,
    image_fill: int = 0,
) -> bytes:
    """Write a minimal PDF whose page content streams are exactly ``pages``.

    - ``/F1`` is Helvetica (WinAnsiEncoding) unless ``fonts`` overrides it; a ``None``
      value in ``fonts`` is also Helvetica, bytes are embedded as a TrueType program.
    - ``ext_gstates`` maps resource name -> ExtGState entries (e.g. ``{"ca": 0}``;
      name values are written with a leading "/").
    - ``ocgs`` maps property name -> default ON (True) / OFF (False) and writes
      ``/OCProperties`` on the catalog.
    - ``images`` maps resource name -> (width, height) of a black DeviceGray image.
    - ``to_unicode`` maps font resource name -> {code: text} ToUnicode CMap.
    - ``forms`` (extension) maps resource name -> (content, /Matrix) form XObjects
      sharing the page resources.
    - ``cid_fonts`` (extension) maps resource name -> TrueType program embedded as a
      Type0 /Identity-H font (CIDFontType2, /CIDToGIDMap /Identity, 2-byte codes);
      its ``to_unicode`` map uses 2-byte codes.
    - ``type1c_fonts`` (extension) maps resource name -> (bare CFF program,
      /Differences as {code: glyph name}) embedded as a /Type1 font (FontFile3
      /Type1C); an empty differences map writes no /Encoding.
    - ``page_extra`` (extension) adds entries to every page dictionary (e.g. /Annots).
    - ``embedded_files`` (extension) maps file name -> bytes, written as an
      /EmbeddedFiles name tree on the catalog.
    - ``info`` (extension) writes a trailer /Info dictionary.
    - ``flate`` (extension) writes page content and image streams with /FlateDecode.
    - ``image_fill`` (extension) is the grey byte every image pixel holds (0 = black).
    """
    w = _Writer()
    catalog = w.reserve()
    pages_obj = w.reserve()

    font_specs: dict[str, bytes | None] = {"F1": None}
    font_specs.update(fonts or {})
    font_refs: dict[str, int] = {}
    for name, program in font_specs.items():
        entries: dict = {"Type": "/Font"}
        if program is None:
            entries.update(
                Subtype="/Type1", BaseFont="/Helvetica", Encoding="/WinAnsiEncoding"
            )
        else:
            base, widths = _truetype_widths(program)
            file_obj = w.add(w.stream(program, {"Length1": len(program)}))
            desc = w.add(
                _pdf(
                    {
                        "Type": "/FontDescriptor",
                        "FontName": f"/{base}",
                        "Flags": 32,
                        "FontBBox": [0, -200, 1000, 900],
                        "ItalicAngle": 0,
                        "Ascent": 900,
                        "Descent": -200,
                        "CapHeight": 700,
                        "StemV": 80,
                        "FontFile2": f"{file_obj} 0 R",
                    }
                )
            )
            entries.update(
                Subtype="/TrueType",
                BaseFont=f"/{base}",
                FirstChar=32,
                LastChar=126,
                Widths=widths,
                FontDescriptor=f"{desc} 0 R",
                Encoding="/WinAnsiEncoding",
            )
        if to_unicode and name in to_unicode:
            entries["ToUnicode"] = (
                f"{w.add(w.stream(_to_unicode_cmap(to_unicode[name])))} 0 R"
            )
        font_refs[name] = w.add(_pdf(entries))

    for name, (program, differences) in (type1c_fonts or {}).items():
        file_obj = w.add(w.stream(program, {"Subtype": "/Type1C"}))
        desc = w.add(
            _pdf(
                {
                    "Type": "/FontDescriptor",
                    "FontName": "/SynthCFF",
                    "Flags": 32,
                    "FontBBox": [0, -200, 1000, 900],
                    "ItalicAngle": 0,
                    "Ascent": 900,
                    "Descent": -200,
                    "CapHeight": 700,
                    "StemV": 80,
                    "FontFile3": f"{file_obj} 0 R",
                }
            )
        )
        entries = {
            "Type": "/Font",
            "Subtype": "/Type1",
            "BaseFont": "/SynthCFF",
            "FirstChar": 32,
            "LastChar": 126,
            "Widths": [600] * 95,
            "FontDescriptor": f"{desc} 0 R",
        }
        if differences:
            diffs: list = []
            for code, glyph in sorted(differences.items()):
                diffs += [code, f"/{glyph}"]
            entries["Encoding"] = {"Type": "/Encoding", "Differences": diffs}
        if to_unicode and name in to_unicode:
            entries["ToUnicode"] = (
                f"{w.add(w.stream(_to_unicode_cmap(to_unicode[name])))} 0 R"
            )
        font_refs[name] = w.add(_pdf(entries))

    for name, program in (cid_fonts or {}).items():
        base, _ = _truetype_widths(program)
        file_obj = w.add(w.stream(program, {"Length1": len(program)}))
        desc = w.add(
            _pdf(
                {
                    "Type": "/FontDescriptor",
                    "FontName": f"/{base}",
                    "Flags": 4,
                    "FontBBox": [0, -200, 1000, 900],
                    "ItalicAngle": 0,
                    "Ascent": 900,
                    "Descent": -200,
                    "CapHeight": 700,
                    "StemV": 80,
                    "FontFile2": f"{file_obj} 0 R",
                }
            )
        )
        cid = w.add(
            _pdf(
                {
                    "Type": "/Font",
                    "Subtype": "/CIDFontType2",
                    "BaseFont": f"/{base}",
                    "CIDSystemInfo": {
                        "Registry": "(Adobe)",
                        "Ordering": "(Identity)",
                        "Supplement": 0,
                    },
                    "FontDescriptor": f"{desc} 0 R",
                    "DW": 600,
                    "CIDToGIDMap": "/Identity",
                }
            )
        )
        entries = {
            "Type": "/Font",
            "Subtype": "/Type0",
            "BaseFont": f"/{base}",
            "Encoding": "/Identity-H",
            "DescendantFonts": [f"{cid} 0 R"],
        }
        if to_unicode and name in to_unicode:
            cmap = _to_unicode_cmap(to_unicode[name], code_len=2)
            entries["ToUnicode"] = f"{w.add(w.stream(cmap))} 0 R"
        font_refs[name] = w.add(_pdf(entries))

    gs_refs = {}
    for name, entries in (ext_gstates or {}).items():
        body = {"Type": "/ExtGState"}
        for k, v in entries.items():
            if isinstance(v, str) and not v.startswith("/") and not v.endswith(" R"):
                v = "/" + v
            body[k] = v
        gs_refs[name] = w.add(_pdf(body))

    ocg_refs = {
        name: w.add(_pdf({"Type": "/OCG", "Name": f"({name})"})) for name in ocgs or {}
    }

    xobjects: dict[str, int] = {}
    for name, (iw, ih) in (images or {}).items():
        header = {
            "Type": "/XObject",
            "Subtype": "/Image",
            "Width": iw,
            "Height": ih,
            "ColorSpace": "/DeviceGray",
            "BitsPerComponent": 8,
        }
        pixels = bytes([image_fill]) * (iw * ih)
        if flate:
            header["Filter"] = "/FlateDecode"
            pixels = zlib.compress(pixels, 9)
        xobjects[name] = w.add(w.stream(pixels, header))

    resources: dict = {"Font": {n: f"{r} 0 R" for n, r in font_refs.items()}}
    if gs_refs:
        resources["ExtGState"] = {n: f"{r} 0 R" for n, r in gs_refs.items()}
    if ocg_refs:
        resources["Properties"] = {n: f"{r} 0 R" for n, r in ocg_refs.items()}

    form_resources = dict(resources)
    if xobjects:
        form_resources["XObject"] = {n: f"{r} 0 R" for n, r in xobjects.items()}
    for name, (content, matrix) in (forms or {}).items():
        data = content.encode("latin-1")
        xobjects[name] = w.add(
            w.stream(
                data,
                {
                    "Type": "/XObject",
                    "Subtype": "/Form",
                    "BBox": list(media_box),
                    "Matrix": list(matrix),
                    "Resources": form_resources,
                },
            )
        )
    if xobjects:
        resources["XObject"] = {n: f"{r} 0 R" for n, r in xobjects.items()}

    page_refs = []
    for content in pages:
        raw = content.encode("latin-1")
        if flate:
            stream = w.add(w.stream(zlib.compress(raw, 9), {"Filter": "/FlateDecode"}))
        else:
            stream = w.add(w.stream(raw))
        page = {
            "Type": "/Page",
            "Parent": f"{pages_obj} 0 R",
            "MediaBox": list(media_box),
            "Resources": resources,
            "Contents": f"{stream} 0 R",
        }
        if rotate:
            page["Rotate"] = rotate
        page.update(page_extra or {})
        page_refs.append(w.add(_pdf(page)))

    w.set(
        pages_obj,
        _pdf(
            {
                "Type": "/Pages",
                "Kids": [f"{r} 0 R" for r in page_refs],
                "Count": len(page_refs),
            }
        ),
    )

    cat: dict = {"Type": "/Catalog", "Pages": f"{pages_obj} 0 R"}
    if ocg_refs:
        on = [f"{ocg_refs[n]} 0 R" for n, state in ocgs.items() if state]
        off = [f"{ocg_refs[n]} 0 R" for n, state in ocgs.items() if not state]
        cat["OCProperties"] = {
            "OCGs": [f"{r} 0 R" for r in ocg_refs.values()],
            "D": {
                "Order": [f"{r} 0 R" for r in ocg_refs.values()],
                "ON": on,
                "OFF": off,
            },
        }
    if embedded_files:
        names: list = []
        for fname, data in embedded_files.items():
            file_obj = w.add(w.stream(data, {"Type": "/EmbeddedFile"}))
            spec = {"Type": "/Filespec", "F": f"({fname})", "EF": {"F": f"{file_obj} 0 R"}}
            names += [f"({fname})", f"{w.add(_pdf(spec))} 0 R"]
        cat["Names"] = {"EmbeddedFiles": {"Names": names}}
    cat.update(extra_catalog or {})
    w.set(catalog, _pdf(cat))
    info_obj = w.add(_pdf(info)) if info else None
    return w.output(catalog, info_obj)
