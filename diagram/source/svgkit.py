"""Small SVG drawing kit: measured text in the app's fonts, shapes, embedded fonts."""
import base64, functools, io
from pathlib import Path
from xml.sax.saxutils import escape

from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont
from fontTools import subset

HERE = Path(__file__).parent
FONTS = {"sans": HERE / "fonts/Onest.ttf", "display": HERE / "fonts/Bricolage.ttf"}

# The app's tokens (source/apps/web/src/styles.css).
C = dict(
    ground="#edf1ef", sheet="#fbfcfb", well="#e3e9e6", ink="#0f1d19", ink2="#4a5a54", ink3="#7f8d88",
    jade="#0c8466", jade_soft="rgba(12,132,102,0.1)", amber="#a8690a", amber_soft="rgba(201,138,22,0.13)",
    coral="#c2412d", coral_soft="rgba(194,65,45,0.1)", on_action="#f2f7f4",
)


@functools.lru_cache(None)
def _metrics(face, weight):
    axes = {"wght": weight} if face == "sans" else {"wght": weight, "opsz": 24, "wdth": 100}
    f = instantiateVariableFont(TTFont(FONTS[face]), axes)
    return f.getBestCmap(), f["hmtx"].metrics, f["head"].unitsPerEm


def width(text, size, face="sans", weight=400):
    cmap, hmtx, upm = _metrics(face, weight)
    return sum(hmtx[cmap.get(ord(ch), cmap[ord("?")])][0] for ch in text) * size / upm


def wrap(text, max_w, size, face="sans", weight=400):
    lines = []
    for para in text.split("\n"):
        line = ""
        for word in para.split(" "):
            cand = f"{line} {word}".strip()
            if line and width(cand, size, face, weight) > max_w:
                lines.append(line)
                line = word
            else:
                line = cand
        lines.append(line)
    return lines


class Svg:
    def __init__(self, w, h):
        self.w, self.h, self.parts, self.defs, self.used = w, h, [], [], {"sans": set(), "display": set()}
        self.css = []  # extra style rules (hover cards)

    def add(self, s):
        self.parts.append(s)

    def text(self, x, y, s, size=16, face="sans", weight=400, fill=C["ink"], anchor="start", ls=None, extra=""):
        self.used[face].update(s)
        fam = "Onest" if face == "sans" else "Bricolage Grotesque"
        lsp = f' letter-spacing="{ls}"' if ls is not None else ""
        self.add(f'<text x="{x:.1f}" y="{y:.1f}" font-family="{fam}" font-size="{size}" font-weight="{weight}" '
                 f'fill="{fill}" text-anchor="{anchor}"{lsp}{extra}>{escape(s)}</text>')

    def rect(self, x, y, w, h, r=0, fill="none", stroke="none", sw=1, extra=""):
        line = "" if " stroke=" in extra else f' stroke="{stroke}" stroke-width="{sw}"'
        self.add(f'<rect x="{x:.1f}" y="{y:.1f}" width="{w:.1f}" height="{h:.1f}" rx="{r}" fill="{fill}"{line}{extra}/>')

    def path(self, d, stroke=C["ink2"], sw=2, fill="none", extra=""):
        self.add(f'<path d="{d}" fill="{fill}" stroke="{stroke}" stroke-width="{sw}" stroke-linecap="round" '
                 f'stroke-linejoin="round"{extra}/>')

    def _font_face(self, face, family, wght):
        chars = "".join(sorted(self.used[face] | set(" ?")))
        if not chars.strip():
            return ""
        opts = subset.Options()
        opts.flavor, opts.layout_features, opts.name_IDs = "woff2", ["kern", "liga", "tnum"], ["*"]
        f = TTFont(FONTS[face])
        s = subset.Subsetter(opts)
        s.populate(text=chars)
        s.subset(f)
        buf = io.BytesIO()
        f.flavor = "woff2"
        f.save(buf)
        b64 = base64.b64encode(buf.getvalue()).decode()
        return (f"@font-face{{font-family:'{family}';font-weight:{wght};"
                f"src:url(data:font/woff2;base64,{b64}) format('woff2');}}")

    def render(self, title, desc):
        css = (self._font_face("sans", "Onest", "100 900") + self._font_face("display", "Bricolage Grotesque", "200 800")
               + "text{font-variant-numeric:tabular-nums;font-kerning:normal}" + "".join(self.css))
        return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {self.w} {self.h}" width="{self.w // 2}" '
                f'height="{self.h // 2}" role="img"><title>{escape(title)}</title><desc>{escape(desc)}</desc>'
                f'<defs><style>{css}</style>{"".join(self.defs)}</defs>{"".join(self.parts)}</svg>')
