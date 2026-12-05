"""What a person can see, measured on grey pixels (reader/documents/visibility.py)."""

from __future__ import annotations

import pytest

from reader.documents.visibility import big_enough, contrast, visible

W, H = 60, 30
BOX = (20, 10, 40, 20)


def _image(background: int, ink: int, box=BOX, ink_share: float = 0.3) -> bytes:
    """``background`` everywhere, and ``ink`` on the first ``ink_share`` of each row inside ``box``."""
    rows = bytearray([background]) * (W * H)
    x0, y0, x1, y1 = box
    for y in range(y0, y1):
        for x in range(x0, x0 + max(1, round((x1 - x0) * ink_share))):
            rows[y * W + x] = ink
    return bytes(rows)


@pytest.mark.parametrize("background, ink, shows", [
    (255, 0, True),      # black on white
    (255, 255, False),   # white on white
    (255, 250, False),   # 250 grey on white
    (255, 200, True),    # light grey on white is still readable
    (20, 255, True),     # light text on dark
    (0, 0, False),       # black on black
])
def test_ink_must_stand_out_from_its_background(background, ink, shows):
    assert visible(_image(background, ink), W, H, BOX) is shows


def test_contrast_is_a_wcag_ratio():
    assert contrast(_image(255, 0), W, H, BOX) == pytest.approx(21.0)
    assert contrast(_image(255, 255), W, H, BOX) == pytest.approx(1.0)


def test_a_box_outside_the_picture_has_no_ink():
    assert contrast(_image(255, 0), W, H, (-30, -30, -10, -10)) == 1.0
    assert contrast(_image(255, 0), W, H, (100, 0, 120, 10)) == 1.0


def test_the_background_is_measured_around_the_box_not_inside_it():
    # A dark box with a white ring: the dark area is ink against the ring.
    assert visible(_image(255, 0, ink_share=1.0), W, H, BOX)
    # A box filling the whole picture has no ring: white is assumed around it.
    assert visible(_image(0, 0), W, H, (0, 0, W, H))


def test_a_few_ink_pixels_are_enough_to_count():
    assert visible(_image(255, 0, ink_share=0.05), W, H, BOX)


@pytest.mark.parametrize("height_px, dpi, readable", [
    (12, 200.0, True),    # 4.3 pt at 200 dpi
    (11, 200.0, False),   # 3.96 pt: too small
    (8, 72.0, True),      # 8 pt
    (8, None, True),      # a picture: 8 px
    (7, None, False),
])
def test_a_line_must_be_big_enough_to_read(height_px, dpi, readable):
    assert big_enough(height_px, dpi) is readable
