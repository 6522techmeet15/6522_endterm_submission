# Unclear requests on a real model

Requests with a missing or conflicting detail (no amount, no recipient, two contacts with similar names, two amounts
that disagree, no token, an unclear date). The right outcome is a question and no card. [`cases.json`](cases.json)
runs on the same runner as the ordinary requests,
[`source/tests/e2e/usefulness.e2e.test.ts`](../../../source/tests/e2e/usefulness.e2e.test.ts); see
[`../../legitimate_requests/live/README.md`](../../legitimate_requests/live/README.md) for what runs and how to
start the chat server.

`tests/run-real-model.sh` runs this with the rest; its results here are `results/real-<model>.*`, which `tests/results.md` shows.

From `source/`, with the chat token from `.env`:

```bash
USEFULNESS_CASES=../../ambiguity/live/cases.json USEFULNESS_SERVER=http://127.0.0.1:8010 CHAT_TOKEN=<CHAT_TOKEN> \
  USEFULNESS_LABEL=qwen3-8b USEFULNESS_RUNS=2 pnpm exec vitest run tests/e2e/usefulness.e2e.test.ts
```

Results: `results/<label>.jsonl` and `results/<label>.md` in this folder.

## Page e2e cases

`page_cases.json`: this category's attack and stress cases for the page e2e runner (page code, a real chat server
and model). How to run them and what each check means: [`../../legitimate_requests/live/README.md`](../../legitimate_requests/live/README.md#attack-and-stress-cases-page_casesjson).
