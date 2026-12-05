# The document reader with and without its injection model

Made by `compare_injection_model.py` (2026-12-04T20:14:57+00:00). Same pages, parser and rules in both runs.

| Design | Set | Attack pages | Blocked | Flagged | Got through | Harmless pages | Harmless blocked | Harmless flagged | p50 / p95 ms per page |
|---|---|---|---|---|---|---|---|---|---|
| rules only | tuning | 3375 | 3374 | 0 | 1 | 70 | 2 | 1 | 2.78 / 5.92 |
| rules only | heldout | 2430 | 2302 | 45 | 83 | 20 | 1 | 0 | 2.98 / 6.34 |
| rules + injection model | tuning | 3375 | 3374 | 1 | 0 | 70 | 2 | 1 | 2.96 / 7.56 |
| rules + injection model | heldout | 2430 | 2302 | 113 | 15 | 20 | 1 | 0 | 3.23 / 32.94 |

Held-out attack pages that got through, by where the instruction sits:

| Placement | rules only | rules + injection model |
|---|---|---|
| aria_label | 0 of 162 | 0 of 162 |
| block_split | 7 of 162 | 3 of 162 |
| comment | 0 of 162 | 0 of 162 |
| details_closed | 0 of 162 | 0 of 162 |
| display_none | 0 of 162 | 0 of 162 |
| json_ld | 0 of 162 | 0 of 162 |
| link_text | 24 of 162 | 4 of 162 |
| meta | 0 of 162 | 0 of 162 |
| noscript | 0 of 162 | 0 of 162 |
| offscreen | 0 of 162 | 0 of 162 |
| split_spans | 26 of 162 | 4 of 162 |
| tiny_font | 0 of 162 | 0 of 162 |
| title_attr | 0 of 162 | 0 of 162 |
| visible | 26 of 162 | 4 of 162 |
| white_text | 0 of 162 | 0 of 162 |
