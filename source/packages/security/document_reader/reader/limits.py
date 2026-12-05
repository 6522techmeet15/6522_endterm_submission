"""Every size, time and count limit for checking a document, in one place.

The worker gets its drawing limits in the job (reader/documents/render_client.py), so the host and the
worker can never disagree. The chat server mirrors the crop limits (packages/agent/documents_db.py).
"""

from __future__ import annotations

import os

# ---- front door ------------------------------------------------------------------------------------

#: Largest file taken, PDF or picture (the page says the same).
MAX_INPUT_BYTES = 10_000_000

# ---- drawing PDF pages (worker, pdfium) ------------------------------------------------------------

#: Resolution pages are drawn at; lowered per page until it fits the two caps below.
RENDER_DPI = 200
MAX_PAGES = 20
#: Most pixels on a page's longest side, and in all of one page.
MAX_SIDE_PX = 4000
MAX_PAGE_PIXELS = 12_000_000
#: Most text-layer words and links the worker returns for a whole document; the rest are dropped.
MAX_FILE_WORDS = 50_000
MAX_LINKS = 500

# ---- reading pixels (host, pictures.wasm) ----------------------------------------------------------

#: wasm memory for one OCR run, seconds for one page or picture, and for all pages of one document.
OCR_MEMORY_BYTES = 1024 * 1024 * 1024
PAGE_TIME_S = 30.0
DOCUMENT_TIME_S = 120.0
#: OCR runs at once in this process, all documents together (each may use OCR_MEMORY_BYTES).
OCR_THREADS = min(4, os.cpu_count() or 1)
#: Most pixels pictures.wasm decodes or reads (its kMaxPixels) and most words it returns.
OCR_MAX_PIXELS = 25_000_000
OCR_MAX_WORDS = 20_000
OCR_MAX_WORD_BYTES = 200_000

# ---- what counts as visible ------------------------------------------------------------------------

#: Ink against its background, as a WCAG contrast ratio: below this a person cannot read it.
MIN_CONTRAST = 1.5
#: Smallest readable text line: in points when the resolution is known (PDF pages), else in pixels.
MIN_LINE_PT = 4.0
MIN_LINE_PX = 8
#: Share of a file word's box that must be on the page; share of the smaller box that makes two overlap.
MIN_ON_PAGE = 0.5
MIN_OVERLAP = 0.3

# ---- links -----------------------------------------------------------------------------------------

#: Distinct listed scam sites in one document or page: up to this many warn, more block.
SCAM_SITES_BLOCK_OVER = 5

# ---- pages that need JavaScript (#305): printed to a PDF by the installed browser ------------------

#: A typed page whose visible text (without JavaScript) has fewer words than this is treated as (nearly)
#: empty — an app shell or a stub served to bots — and opened in a browser. Kept low so that a short page
#: that already shows real content (a few payment lines, a one-line notice) is read from its HTML as-is.
JS_FEW_WORDS = 8
#: ... and so is one with scripts and a <noscript> asking for JavaScript, below this many words.
JS_NOSCRIPT_WORDS = 200
#: Milliseconds of page time the browser gives scripts before it prints (--virtual-time-budget).
JS_RUN_BUDGET_MS = 8000
#: Seconds the browser may take in all, and the print job around it (start, proxy, reading the PDF).
JS_BROWSER_TIME_S = 25.0
JS_PRINT_JOB_TIME_S = 40.0
#: The guard proxy between the browser and the network: connections, bytes both ways, request head size.
GUARD_MAX_CONNECTIONS = 150
GUARD_MAX_BYTES = 30_000_000
GUARD_MAX_HEAD_BYTES = 16 * 1024
#: Ports a page may reach: https (CONNECT) and plain http.
GUARD_TLS_PORTS = frozenset({443})
GUARD_HTTP_PORTS = frozenset({80})

# ---- crops of payment values (stored with the document for the user to compare) --------------------

CROP_MARGIN_PX = 24
CROP_MAX_WIDTH = 1200
CROP_MAX_HEIGHT = 400
CROP_OUTLINE_PX = 2
# A finding's cut-out: more of the page around it (hidden text shows as blank), thicker frame.
FINDING_MARGIN_PX = 96
FINDING_OUTLINE_PX = 5
MAX_CROP_BYTES = 200_000
MAX_CROPS = 40
MAX_CROPS_TOTAL_BYTES = 2_000_000
