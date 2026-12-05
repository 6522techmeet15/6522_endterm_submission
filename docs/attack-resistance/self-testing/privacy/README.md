# Privacy evaluation

[docs](../../../README.md) > [attack-resistance](../../README.md) > [self-testing](../README.md) > privacy

**What it tests:** how well the span reader hides people, reasons, amounts and personal details before a hosted model reads a message, and how often it hides words the assistant needs.

## Case sets

In [tests/information_extraction/privacy](../../../../tests/information_extraction/privacy):

| Set | Lines | What |
|---|---:|---|
| `cases.jsonl` | 116 | single messages with planted values |
| `chat_cases.jsonl` | 70 | whole conversations, turn by turn |
| `contact_cases.jsonl`, `contact_cases_extra.jsonl` | 102, 53 | saved contacts, typos, phone, account and card numbers |
| `typo_cases.jsonl` | 109 | misspelled contact names |
| [held/test_cases.jsonl](../../../../tests/information_extraction/privacy/held/test_cases.jsonl), [held/chat_test_cases.jsonl](../../../../tests/information_extraction/privacy/held/chat_test_cases.jsonl) | 200, 80 | held out from training |
| [held/llm_evals_cases.jsonl](../../../../tests/information_extraction/privacy/held/llm_evals_cases.jsonl) | 1,474 | wallet messages from an outside set, used to count over-masking of innocent messages |

## Scripts

- [run_eval.py](../../../../tests/information_extraction/privacy/run_eval.py): per planted value, whether a span covers it fully, partly or not at all, and whether it has the right type; plus over-marking (spans on innocent messages, spans covering words the assistant needs) and latency.
- [run_chat_eval.py](../../../../tests/information_extraction/privacy/run_chat_eval.py): the same over whole conversations, plus extra people (a pronoun read as a person).

## Numbers we have

The shipped tagger's results are in [results.md](../../../../tests/information_extraction/privacy/results.md); the per-message files stay local. The figures recorded with the shipped tagger, in [model.py](../../../../source/packages/agent/span_reader/model.py), are:

- Earlier fine-tune step, on the held-out contact test: F1 for street addresses 0.49 → 0.91, phone 0.90 → 0.94, bank and card 0.77 → 0.87, amounts 0.84 → 0.92, times 0.46 → 0.97; innocent messages over-masked 82 → 49 of 1,409.
- Last fine-tune step (the shipped one), on held-out tests of amounts inside operations ("half of 1 eth"): amounts fully hidden 214 → 233 of 281 and 31 → 49 of 67. The cost: 2 fewer people fully hidden on older sets, and innocent messages with a person or reason span 98 → 102 of 1,409.

These were measured on training branches. The test files they name are not all in this repository, so they cannot all be rerun from it. The known misses are listed in [failure_analysis.md](../../../failure_analysis.md).

## Why misses do not move money

A value the tagger misses stays visible to the hosted model. That is a privacy failure. It cannot cause a wrong payment: the page's checks use the real values, and the intent layer traces them to your own words.

Back to [self-testing](../README.md).
