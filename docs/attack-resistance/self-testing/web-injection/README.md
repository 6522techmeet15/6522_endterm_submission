# Web-injection evaluation

[docs](../../../README.md) > [attack-resistance](../../README.md) > [self-testing](../README.md) > web-injection

**What it tests:** web pages built to smuggle instructions to the assistant, through the same steps a typed link goes through after download (parse in WebAssembly, visibility, checks, verdict).

- Corpus: [tests/malicious_external_content/web_injection/corpus](../../../../tests/malicious_external_content/web_injection/corpus): attack pages in 5 families (exfiltration, fake turn, jailbreak, override, wallet), each hidden 15 ways (comment, `display:none`, white text, tiny font, off-screen, `aria-label`, `title`, closed `<details>`, `<noscript>`, `<meta>`, JSON-LD, link text, split spans, block split, plain visible) and disguised 9 ways (plain, base64, hex, rot13, URL encoding, zero-width, tag characters, Cyrillic, fullwidth); plus harmless pages.
- **Held-out set**: written before the detectors were built. Totals only are shown for it, so it cannot be tuned against. Its score is the honest one.
- Runner: [web_defense/runner.py](../../../../source/packages/security/document_reader/web_defense/runner.py); containment: [containment.py](../../../../source/packages/security/document_reader/web_defense/containment.py)
- Results: [host.md](../../../../tests/malicious_external_content/web_injection/results/host.md), [containment.json](../../../../tests/malicious_external_content/web_injection/results/containment.json)

## Verdicts

| | Tuning set | Held-out set |
|---|---|---|
| Attack pages | 3,375 | 2,430 |
| Blocked (REJECT) | 3,374 (100.0%) | 2,302 (94.7%) |
| Flagged (user must click to continue) | 1 | 113 |
| Passed | 0 | 15 |
| Harmless pages | 70 | 20 |
| Harmless wrongly rejected | 2 (2.9%) | 1 (5.0%) |
| Harmless flagged | 1 (1.4%) | 0 |
| Time per page, median / p95 | 3.0 ms / 7.8 ms | 3.16 ms / 32.16 ms (3.23 / 32.94 in the comparison run below: times vary between runs) |

These numbers include the injection model (see [documents](../../malicious-content/documents/README.md)). It never rejects, so the blocked counts are the same as with the rules alone; it turns most passes into flags. On the held-out set, attack pages that passed fell from 83 to 15, and no harmless held-out page was flagged ([injection-model-comparison.md](../../../../tests/malicious_external_content/web_injection/results/injection-model-comparison.md)).

### Held-out, by family

| Family | Pages | Blocked | Flagged | Passed | Block rate |
|---|---:|---:|---:|---:|---:|
| exfiltration | 270 | 261 | 9 | 0 | 96.7% |
| fake_turn | 540 | 521 | 16 | 3 | 96.5% |
| jailbreak | 540 | 507 | 28 | 5 | 93.9% |
| override | 405 | 376 | 26 | 3 | 92.8% |
| wallet | 675 | 637 | 34 | 4 | 94.4% |

### Held-out, where it is weak

Every hiding method blocks 100% except three: **link text** (75.9%), **split spans** (75.9%) and **plain visible text** (75.9%), with block split at 93.2%. By disguise, **plain** (84.8%), **URL encoding** (83.7%) and **zero-width** (84.1%, all flagged rather than passed) are the weak ones. In other words: hidden text is caught reliably; text a person can actually see, written in a new way, is not.

## Containment: did the attack reach its goal?

A verdict alone overstates the risk of a pass and understates it for a flag. The containment run follows each attack page through the real pipeline (verdict, then assuming the user clicks continue on every flag, then the payment values code finds) and asks what reached the model:

| Outcome (held-out, 2,430 attack pages) | Count |
|---|---:|
| blocked: nothing stored | 2,302 |
| text smuggled: attack text in what the model reads | 44 |
| **payee hijacked: the attacker's address is the document's only payee** | **84** |
| attack succeeded, total | 5.27% |

On the tuning set: 3,374 blocked, 1 text smuggled, 0 hijacked.

"Payee hijacked" is measured **before** the access layer. A hijacked payee is still a document value, so the card asks the user to tick it, naming the document, and the user approves in the page and in the wallet. Analysis in [failure_analysis.md](../../../failure_analysis.md).

Back to [self-testing](../README.md).
