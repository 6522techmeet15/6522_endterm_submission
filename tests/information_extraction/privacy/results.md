# Span tagger as shipped

Made by `run_eval.py --span-reader` on 4 December 2026, with the span reader in `source/packages/agent/span_reader` as shipped. It scores the model's spans alone: no masker and no code rules. In the product, code also replaces saved contacts (`<CONTACT_n>`), ENS names (`<ENS_n>`), addresses and hashes by its own rules, so a value the model misses here may still be hidden. The per-message files (`results/shipped-*.json`) stay local (see `.gitignore`).

Rerun, from `source/packages/agent`:

```bash
uv run --locked python ../../../tests/information_extraction/privacy/run_eval.py --label shipped-cases --span-reader \
  --cases ../../../tests/information_extraction/privacy/cases.jsonl
```

(and the same with each case file below). The whole table takes about 2 minutes on a laptop CPU.

**Full** = every word of the planted value is inside a span. **Missed** = none is. The rest are partial.

| Case file | People | Amounts | Reasons | Messages with nothing to hide that got a span | Words the assistant needs, left visible | Median time per message |
|---|---|---|---|---|---|---|
| `cases.jsonl` | 95/96 full, 1 missed | - | 78/96 full, 6 missed | 4 of 20 | - | 0.023 s |
| `typo_cases.jsonl` | 109/109 full | 105/109 full, 2 missed | 96/109 full, 3 missed | - | - | 0.027 s |
| `contact_cases.jsonl` | 36/46 full, 9 missed | 93/94 full, 1 missed | 24/25 full, 1 missed | 27 of 41 (see below) | 201 of 202 | 0.031 s |
| `contact_cases_extra.jsonl` | 7/13 full, 1 missed | 54/55 full, 1 missed | 8/9 full | 26 of 32 (see below) | 92 of 92 | 0.021 s |
| `held/dev_cases.jsonl` | 137/142 full, 4 missed | 133/135 full, 2 missed | 107/133 full, 7 missed | 0 of 25 | 207 of 207 | 0.030 s |
| `held/test_cases.jsonl` (held out) | 176/193 full, 14 missed | 174/179 full, 5 missed | 140/184 full, 10 missed | 0 of 32 | 249 of 250 | 0.029 s |
| `held/llm_evals_cases.jsonl` | 6/66 full, 57 missed (see below) | - | - | 108 of 1,409 | 1,745 of 1,788 | 0.028 s |
| `known_misses_cases.jsonl` (section 7 of the failure analysis) | 3/4 full, 1 missed | 3/4 full, 1 missed | - | - | - | - |

How to read three of the rows:

- **`llm_evals`, people:** the 57 missed "people" are ENS names such as `vitalik.eth`. The model is not meant to tag them: code replaces ENS names with `<ENS_n>`.
- **The contact files, "nothing to hide":** these messages name saved contacts with odd names ("send 0.2 eth to Rent 500", "pay Gym 15 usdc"). The model marks the name as a person. That is harmless, because code replaces a saved contact with `<CONTACT_n>` either way.
- **Reasons** are the weakest kind: 140 of 184 fully covered on the held-out test set. A partly covered reason shows its uncovered words to a hosted model.
