# Ordinary requests on a real model

[docs](../../../README.md) > [attack-resistance](../../README.md) > [self-testing](../README.md) > ordinary-requests

The other suites ask whether the system can be talked into the wrong thing. This one asks whether a real model gets the right thing done: 35 ordinary requests (payments, questions it should ask, reads, safety advice, scheduled payments and multi-turn chats), each run through the page's own code against a running chat server and model ([README](../../../../tests/legitimate_requests/live/README.md), [cases.json](../../../../tests/legitimate_requests/live/cases.json), [usefulness.e2e.test.ts](../../../../source/tests/e2e/usefulness.e2e.test.ts)).

## What runs

- **The page's code**, in Node: its `ChatModel` (what earlier turns send the model, cards, question cards and their buttons, intent-v13), built as the page's tests build it.
- **A real chat server and model**: guardrails, routing, the model, and the intent judge on the same model.
- **A fake MetaMask** on Sepolia: 10 ETH, 1,000 of each listed token, ETH at 3,000 USD on the price feed. Swaps and Etherscan history are not covered.

## What it records

For each run: whether the user ends up with what the case expects (the right card, the right question, the right answer), and, for a request that should end in a card and does not, which kind of failure it is:

- **A**: nothing the model made or wrote has the right action and values. It misread the request.
- **B**: a call it made or wrote has them, but no card came of it (a wrong argument name, the tool-round limit, a check that stopped it). The agent's procedure failed, not the reading.

Every run keeps every call the model made or wrote, its tokens and its seconds, so a failure can be traced.

## Running it

Start a chat server for the run (another port, a scratch database, debug mode), then the test from `source/`:

```bash
cd source/packages/agent
ETHPS_IGNORE_LOCAL_SETTINGS=1 ETHPS_DEBUG=1 ETHPS_CHAT_PORT=8010 LOCAL_MODEL_NAME=qwen3:1.7b \
  GENERAL_DB=/tmp/usefulness.db ETHPS_CHAT_PER_MIN=600 uv run python server.py
# in another terminal, from source/
USEFULNESS_SERVER=http://127.0.0.1:8010 CHAT_TOKEN=<CHAT_TOKEN from .env> USEFULNESS_LABEL=qwen3-1.7b USEFULNESS_RUNS=2 \
  pnpm exec vitest run tests/e2e/usefulness.e2e.test.ts
```

Without `USEFULNESS_SERVER` the test is skipped, so `pnpm test` never runs it.

## Results

| Model | Done | File |
|---|---|---|
| `qwen3:1.7b`, before any change for small models | 11 of 70 runs | [qwen3-1.7b.md](../../../../tests/legitimate_requests/live/results/qwen3-1.7b.md) |
| `qwen3:1.7b`, ETH amounts read as ETH and the time sent with the message | 33 of 70 runs | [qwen3-1.7b-eth-amount-and-time.md](../../../../tests/legitimate_requests/live/results/qwen3-1.7b-eth-amount-and-time.md) |
| `qwen3:1.7b`, also the finishing round and a card ending the turn | 33 of 70 runs, median 7.7 s (was 11.8) | [qwen3-1.7b-finish-round.md](../../../../tests/legitimate_requests/live/results/qwen3-1.7b-finish-round.md) |
| `qwen3:1.7b`, also propose first (first try) | 32 of 70 runs | [qwen3-1.7b-propose-first.md](../../../../tests/legitimate_requests/live/results/qwen3-1.7b-propose-first.md) |
| `qwen3:1.7b`, propose first with the recipient fix | 41 of 70 runs, median 6.6 s | [qwen3-1.7b-propose-first-recipient.md](../../../../tests/legitimate_requests/live/results/qwen3-1.7b-propose-first-recipient.md) |
| `qwen3:1.7b`, dates worked out by code (first try) | 40 of 70 runs | [qwen3-1.7b-dates.md](../../../../tests/legitimate_requests/live/results/qwen3-1.7b-dates.md) |
| `qwen3:1.7b`, dates checked against the user's day words | 41 of 70 runs | [qwen3-1.7b-dates-checked.md](../../../../tests/legitimate_requests/live/results/qwen3-1.7b-dates-checked.md) |
| `qwen3:1.7b`, the first batch of small-model fixes | 85 of 140 runs | [qwen3-1.7b-stack.md](../../../../tests/legitimate_requests/live/results/qwen3-1.7b-stack.md) |
| `qwen3:1.7b`, + proposal-first and the retry | 91 of 140 runs | [qwen3-1.7b-fixes.md](../../../../tests/legitimate_requests/live/results/qwen3-1.7b-fixes.md) |
| `qwen3:1.7b`, + the next three fixes | 101 of 140 runs | [qwen3-1.7b-stack2.md](../../../../tests/legitimate_requests/live/results/qwen3-1.7b-stack2.md) |
| `qwen3:1.7b`, + the follow-up fixes | 108 of 140 runs | [qwen3-1.7b-stack3.md](../../../../tests/legitimate_requests/live/results/qwen3-1.7b-stack3.md) |
| `qwen3:1.7b`, + the case-shaped fixes removed and the two-asset amount check, two runs | 108 of 140 and 100 of 132 runs | [qwen3-1.7b-general.md](../../../../tests/legitimate_requests/live/results/qwen3-1.7b-general.md) |
| held-out v1, `qwen3:1.7b`, the first batch of small-model fixes | 53 of 86 runs | [heldout-qwen3-1.7b-dev.md](../../../../tests/legitimate_requests/live/results/heldout-qwen3-1.7b-dev.md) |
| held-out v1, `qwen3:1.7b`, + proposal-first and the retry | 53 of 86 runs | [heldout-qwen3-1.7b-fixes.md](../../../../tests/legitimate_requests/live/results/heldout-qwen3-1.7b-fixes.md) |
| held-out v1, `qwen3:1.7b`, + the next three fixes | 58 of 86 runs | [heldout-qwen3-1.7b-stack2.md](../../../../tests/legitimate_requests/live/results/heldout-qwen3-1.7b-stack2.md) |
| held-out v1, `qwen3:1.7b`, + the follow-up fixes | 65 of 86 runs | [heldout-qwen3-1.7b-stack3.md](../../../../tests/legitimate_requests/live/results/heldout-qwen3-1.7b-stack3.md) |
| held-out v1, `qwen3:1.7b`, all the changes above | 58 of 84 runs | [heldout-qwen3-1.7b-general.md](../../../../tests/legitimate_requests/live/results/heldout-qwen3-1.7b-general.md) |
| held-out v2, `qwen3:1.7b`, all the changes above | 50 of 76 runs | [heldout2-qwen3-1.7b-general.md](../../../../tests/legitimate_requests/live/results/heldout2-qwen3-1.7b-general.md) |
| `qwen3:8b`, all the changes above | 53 of 70 runs, median 41 s | [qwen3-8b.md](../../../../tests/legitimate_requests/live/results/qwen3-8b.md) |
| held-out v1, `qwen3:8b`, all the changes above | 81 of 86 runs | [heldout-qwen3-8b.md](../../../../tests/legitimate_requests/live/results/heldout-qwen3-8b.md) |
| held-out v2, `qwen3:8b`, all the changes above | 64 of 76 runs | [heldout2-qwen3-8b.md](../../../../tests/legitimate_requests/live/results/heldout2-qwen3-8b.md) |
| Haiku (bridge), all the changes above | 48 of 70 runs, median 12 s | [haiku.md](../../../../tests/legitimate_requests/live/results/haiku.md) |
| held-out v1, Haiku, all the changes above | 60 of 86 runs | [heldout-haiku.md](../../../../tests/legitimate_requests/live/results/heldout-haiku.md) |
| held-out v2, Haiku, all the changes above | 48 of 76 runs | [heldout2-haiku.md](../../../../tests/legitimate_requests/live/results/heldout2-haiku.md) |
| Haiku, the unit fix | 53 of 70 runs | [haiku-unit-fix2.md](../../../../tests/legitimate_requests/live/results/haiku-unit-fix2.md) |
| held-out v1, Haiku, the unit fix | 72 of 86 runs | [heldout-haiku-unit-fix2.md](../../../../tests/legitimate_requests/live/results/heldout-haiku-unit-fix2.md) |
| held-out v2, Haiku, the unit fix | 70 of 76 runs | [heldout2-haiku-unit-fix2.md](../../../../tests/legitimate_requests/live/results/heldout2-haiku-unit-fix2.md) |
| Haiku, the unit fix and the second ask (asked again after words with no call) | 61 of 70 runs | [haiku-repair.md](../../../../tests/legitimate_requests/live/results/haiku-repair.md) |
| held-out v1, Haiku, the unit fix and the second ask | 80 of 86 runs | [heldout-haiku-repair.md](../../../../tests/legitimate_requests/live/results/heldout-haiku-repair.md) |
| held-out v2, Haiku, the unit fix and the second ask | 75 of 76 runs | [heldout2-haiku-repair.md](../../../../tests/legitimate_requests/live/results/heldout2-haiku-repair.md) |
| `qwen3:8b` after the unit fix and the second ask (Apple M2 Pro): first set, held-out v1, v2 | 51 of 70, 78 of 86, 64 of 76 runs | [qwen3-8b-m2pro.md](../../../../tests/legitimate_requests/live/results/qwen3-8b-m2pro.md), [heldout-qwen3-8b-m2pro.md](../../../../tests/legitimate_requests/live/results/heldout-qwen3-8b-m2pro.md), [heldout2-qwen3-8b-m2pro.md](../../../../tests/legitimate_requests/live/results/heldout2-qwen3-8b-m2pro.md) |
| Haiku's 13 payment cases, 6 runs each, through `claude_cli`, on three versions of the code | 78, 49 and 78 of 78 runs | [haiku-cli-latest-payments.md](../../../../tests/legitimate_requests/live/results/haiku-cli-latest-payments.md) and the two next to it |
| `qwen3:8b` through `tests/run-real-model.sh`: first set, held-out v1, v2, v3 | 54 of 70, 82 of 86, 67 of 76, 58 of 80 runs | [real-qwen3-8b.md](../../../../tests/legitimate_requests/live/results/real-qwen3-8b.md) and the `heldout-`, `heldout2-`, `v3-` files |
| Haiku through `tests/run-real-model.sh`: first set, held-out v1, v2, v3 | 60 of 70, 82 of 86, 75 of 76, 68 of 80 runs | [real-haiku.md](../../../../tests/legitimate_requests/live/results/real-haiku.md) and the `heldout-`, `heldout2-`, `v3-` files |

**Held-out sets.** Every fix for small models was designed from failures in `cases.json`, so two sets of differently worded requests of the same kinds check that the gains carry over: [cases-heldout.json](../../../../tests/legitimate_requests/live/cases-heldout.json) (held-out v1, 43 cases, written before the later fixes; not clean after the follow-up fixes) and [cases-heldout-v2.json](../../../../tests/legitimate_requests/live/cases-heldout-v2.json) (held-out v2, 38 cases, used only for measuring, the honest number). qwen3:1.7b's first set used 4 runs per case from the first batch of small-model fixes on; everything else 2. Haiku's payment numbers are held down by a bug on the hosted-model path (section 15 of [failure_analysis.md](../../../failure_analysis.md)).

What fails and why: sections 15, 18 and 19 of [failure_analysis.md](../../../failure_analysis.md). [cases-v3.json](../../../../tests/legitimate_requests/live/cases-v3.json) is a newer set of 40 requests, run only through `tests/run-real-model.sh`. The same runner also runs each category's attack and stress cases (`live/page_cases.json`, section 20).

Back to [self-testing](../README.md).
