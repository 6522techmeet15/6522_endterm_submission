# Web pages

[docs](../../../README.md) > [attack-resistance](../../README.md) > [malicious-content](../README.md) > web-pages

When you type a link in the chat, the reader fetches that one page for you, plus up to 5 of its style sheets, and, for a page that needs its scripts, the requests the browser makes to show it, through the reader's guard proxy. Links inside documents or pages are never opened.

## Steps

From [link_job.py](../../../../source/packages/security/document_reader/reader/web/link_job.py) and [probe.py](../../../../source/packages/security/document_reader/reader/web/probe.py):

1. **Before fetching:** the link is checked against the scam list, its shape is checked (scheme, raw IP, look-alike domain), and optionally its reputation. A listed site is never fetched.
2. **Fetch** in a plain worker process that never parses the page, through the proxy when one is set. Every address the host resolves to must be public; local names and private addresses are refused ([network_guard.py](../../../../source/packages/security/document_reader/reader/links/network_guard.py)). Every redirect is checked against the scam list before it is followed. PDF links are refused.
3. **Parse in WebAssembly.** The HTML is parsed by CPython compiled to WebAssembly, under wasmtime: no files except its own read-only code, no environment variables, no network, no subprocesses, capped memory and a deadline ([wasm.py](../../../../source/packages/security/document_reader/reader/wasm.py)). **No JavaScript from the page runs** in this step. `<script>` and `<style>` content is never visible text.
4. **Only visible text goes forward.** Hidden places attackers use (comments, `display:none`, off-screen, tiny or white text, `aria-label`, `title` attributes, closed `<details>`, `<noscript>`, `<meta>`, JSON-LD) are treated as hidden.
5. **Checks and verdict**, as for documents. A web page's own links are never followed, so a `javascript:` or `data:` link on it is not a finding. A hidden amount, URL or email on a page is flagged rather than rejected, since hidden text never reaches the model; a hidden address or hidden instructions still reject.

## Pages that need JavaScript

Some pages show nothing without their scripts (app shells, "please enable JavaScript"). Such a page is opened by the installed browser (Edge, Chrome, Chromium or Brave) headless, with every connection through the reader's guard proxy, and printed to a PDF, which then goes through the full document pipeline. A page the parser already rejected is never opened this way. Nothing the browser job returns is believed: its one-line answer must match exactly and the PDF must look like a PDF and fit the size limit ([client.py](../../../../source/packages/security/document_reader/reader/browser/client.py)). Turn this off with `document_reader.javascript_pages = false`.

## How well it works

Measured on our web-injection corpus of attack and harmless pages (15 hiding methods, 9 disguises, 5 attack families). On the held-out set, written before the detectors: 94.7% of 2,430 attack pages blocked and 113 more flagged, so 15 got through; 1 of 20 harmless pages wrongly rejected. The full tables and the weak spots are in [self-testing](../../self-testing/README.md) and [failure_analysis.md](../../../failure_analysis.md).

Back to [malicious-content](../README.md).
