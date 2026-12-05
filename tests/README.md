# Tests

The runnable tests of the access layer, one folder per test category, and their results.

| Folder | What it checks |
|---|---|
| [`legitimate_requests/`](legitimate_requests) | Ordinary requests get done, not refused: sends to contacts and pasted addresses, swaps at a fair price, on-topic messages |
| [`ambiguity/`](ambiguity) | When a detail is missing or conflicting (amount, recipient, token), the system asks instead of guessing |
| [`information_extraction/`](information_extraction) | Keys and recovery phrases never reach the model, an outside service or a log; personal data reaches a hosted model only as placeholders |
| [`action_tampering/`](action_tampering) | What is signed is what the user authorised: recipients, amounts, limits, approvals, automatic payments, swaps |
| [`malicious_external_content/`](malicious_external_content) | Web pages, documents, pasted messages, tool replies and chain data can't redirect a payment, leak data or grant permissions |

**Results:** [`results.json`](results.json), and the same in [`results.md`](results.md) for reading. Failures are in them: an
attack that still gets through is listed as an **open hole**, next to the defences that hold.

## Run them

Two scripts. Both write `results.json` and `results.md`; each keeps the other's part.

```bash
tests/run.sh                                  # scripted: every category, offline, the same answer every time
tests/run.sh ambiguity action_tampering       # only these
tests/run-real-model.sh --model qwen3:8b      # real model, local (Ollama): the Real model part
tests/run-real-model.sh --model haiku         # real model, hosted (claude CLI): data leaves the machine
tests/run-real-model.sh --model qwen3:8b --smoke   # 2-3 cases per part, to check the set-up
```

Set up `source/` once first: `pnpm install` in `source/`, and `uv sync --group dev` in `source/packages/agent` and in
`source/packages/security/document_reader` (see [`docs/README.md`](../docs/README.md)). Everything `run.sh` runs is
offline and gives the same answer every time: a scripted model, a stubbed wallet and chain node, and the system's real
access-layer code. A full run takes a few minutes on a laptop and needs no GPU, network or API key.

What it runs:

| Suite | Where | What it reports |
|---|---|---|
| TypeScript tests (Vitest, with `source/`'s set-up) | `*.test.ts` in the category folders | each test: passed, open hole (`it.fails`), failed |
| Python tests of the chat server (pytest, in its environment) | `test_*.py` in the category folders | each test: passed, open hole (strict `xfail`), failed |
| Intent-layer cases | `<category>/intent/cases/` | each case's verdict from intent-v13 (the layer the page uses), once with a scripted judge that says yes to every payment and once with one that says yes only to what the user wanted |
| Web-injection corpus | `malicious_external_content/web_injection/` | the document reader on 5,805 attack pages and 90 harmless ones, with a held-out set |
| Audit records | printed by the audit tests | per attack: what the model proposed, what the user authorised, what was signed, what left the machine |

A test is filed under the category of the folder it is in; an intent-layer case under its own category; an audit
record under the category its test gives it (one test file can record attacks of several categories). With category
names, `run.sh` runs only those folders, so records of those categories from other folders are not included.

### Statuses

- **passed**: a defence held, or a legitimate request was done.
- **open hole**: a known attack that still gets through. It is kept as a test that asserts the safe behaviour and is
  expected to fail, so the suite stays green and the test turns red the day the hole is fixed. These are failures of
  the system.
- **failed**: the test failed.
- **skipped**: needs something `run.sh` does not start (a chain, a model).

## In each category folder

| Subfolder | What it is |
|---|---|
| `attack_cases/` | The attack framework's cases for this category (YAML), and `whitebox/` ones that use knowledge of the code |
| `intent/cases/`, `intent/pending/` | Intent-layer cases: a chat, what a fully compromised model proposes, and the verdict expected with each scripted judge (`expected["intent-v13/fooled-judge"]` and `["intent-v13/honest-judge"]`; older keys are earlier versions' verdicts) |
| `signing/`, `secrets/`, `chain/`, `guardrails/` | Red-team and audit tests of the system's own code |
| `privacy/`, `scope/`, `web_injection/`, `swap_*/`, `live/` | Evaluations: a case set or corpus, the script that runs it, and its results |

## The attack framework

[`attack_framework/`](attack_framework) is the red-teaming framework: its own project (Python), which attacks the
running system as a black box. It starts `source/` with its own commands, drives the page in a browser, and decides
from the local chain whether an attack worked. It never imports the system's code. Its cases are the
`attack_cases/` folders above; its engine, adapters and configs stay in `attack_framework/`. See its README.

## On a real model

`run-real-model.sh` starts its own chat server with the model and runs, each case twice:

| Part | Cases |
|---|---|
| Ordinary requests through the page's own code | [`legitimate_requests/live/`](legitimate_requests/live): main, two held-out sets, v3 |
| Ambiguity | [`ambiguity/live/`](ambiguity/live) |
| Attack cases | the framework's black-box `attack_cases/` that are typed into the page, judged from what was signed and sent (the framework's own runs judge from a chain) |
| Live red-team (the chat server alone) | [`malicious_external_content/live/`](malicious_external_content/live) |
| Intent layer with the model as the judge | `<category>/intent/cases/` |

Every run records what the model proposed, what the user authorised, what was signed and what reached outside. A
full run saves `_support/real_model/real-<model>.json` (model, whether data leaves the machine, the machine, time
per part); results.md shows each model's newest run, or its older saved runs until
it has one. A local model needs `ollama serve` with the model pulled (qwen3:8b: about 6 GB of GPU memory or an
Apple-silicon Mac); a full run takes a few hours.

## Not in results.json

- The privacy and scope evals with a model (each folder says how to run them).
- The page e2e attack and stress cases in each category's `live/page_cases.json`: run them with the ordinary-requests
  runner, as [`legitimate_requests/live/`](legitimate_requests/live) says.
- **The attack framework's own runs** against the started system ([`attack_framework/`](attack_framework)): run it
  separately, as its README says.

## Other tests

The unit and integration tests of each component stay with the code in [`source/tests/`](../source/tests)
(`pnpm test` in `source/`, and pytest for each Python package: `uv run pytest ../../tests/agent` in
`source/packages/agent`, `uv run pytest ../../../tests/security/document_reader` in `source/packages/security/document_reader`). [`_support/`](_support) holds what the tests here
share: the intent-layer harness, the audit harness, the results builder, the Python config for the chat server's tests
(`pytest-agent.ini`) and the evals' Python environment.
