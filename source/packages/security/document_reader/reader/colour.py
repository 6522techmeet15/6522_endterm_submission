"""Colour maths shared by the web page visibility rules and the drawn-page contrast check
(reader/documents/visibility.py). Standard library only, so it can run inside the WebAssembly sandbox
(see reader/web/html_core.py)."""

from __future__ import annotations

Rgb = tuple[float, float, float]

SAME_COLOUR_DELTA_E = 10.0

# D65 reference white for sRGB -> XYZ.
_XN, _YN, _ZN = 0.95047, 1.0, 1.08883


def _linear(c: float) -> float:
    c = min(max(c, 0.0), 1.0)
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def _lab(rgb: Rgb) -> tuple[float, float, float]:
    r, g, b = (_linear(c) for c in rgb)
    x = 0.4124564 * r + 0.3575761 * g + 0.1804375 * b
    y = 0.2126729 * r + 0.7151522 * g + 0.0721750 * b
    z = 0.0193339 * r + 0.1191920 * g + 0.9503041 * b

    def f(t: float) -> float:
        return t ** (1 / 3) if t > (6 / 29) ** 3 else t / (3 * (6 / 29) ** 2) + 4 / 29

    fx, fy, fz = f(x / _XN), f(y / _YN), f(z / _ZN)
    return 116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)


def delta_e(rgb1: Rgb, rgb2: Rgb) -> float:
    """CIE76 colour difference between two sRGB colours (components 0..1, D65)."""
    l1, a1, b1 = _lab(rgb1)
    l2, a2, b2 = _lab(rgb2)
    return ((l1 - l2) ** 2 + (a1 - a2) ** 2 + (b1 - b2) ** 2) ** 0.5
