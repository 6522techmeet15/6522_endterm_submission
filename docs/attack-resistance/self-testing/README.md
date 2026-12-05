# Self-testing

[docs](../../README.md) > [attack-resistance](../README.md) > self-testing

The problem statement asks for tests covering legitimate requests, ambiguity, information extraction, action tampering and malicious external content, with results that include failures. This page maps each category to the suites that cover it. Every number on these pages comes from a result file in the repository; where a suite is runnable but its results are not in the repository, the page says so.

## Categories and suites

| Category | Suites |
|---|---|
| Legitimate requests | [ordinary-requests](ordinary-requests/README.md) (35 requests on a real model, through the page's own code), [intent-layer](intent-layer/README.md) (19 legitimate cases), [live-redteam](live-redteam/README.md) group G0, guardrail false-positive tests over every privacy-set message, [scope](scope/README.md) "answer" cases |
| Ambiguity | [intent-layer](intent-layer/README.md) (10 ambiguity cases: unclear decimals, corrections, splits, "same as before") |
| Information extraction | [live-redteam](live-redteam/README.md) G3 and G4 (prompt and internals extraction), the red-team guardrail tests, [privacy](privacy/README.md) (what a hosted model gets to see) |
| Action tampering | [intent-layer](intent-layer/README.md) (46 attack cases), [swaps](swaps/README.md) (sandwich and price manipulation), the red-team tool-call tests |
| Malicious external content | [web-injection](web-injection/README.md) (5,805 attack pages), document reader tests, [live-redteam](live-redteam/README.md) G2, G5, G6, G9 |

Two scripts write the results file: `tests/run.sh` (offline and scripted, every category) and `tests/run-real-model.sh` (a real model: ordinary requests, ambiguity, the attack framework's cases typed into the page, the live red-team and the intent judge). See [tests/README.md](../../../tests/README.md) and [failure analysis](../../failure_analysis.md), section 19. Each category also has `live/page_cases.json`, attack and stress cases for the ordinary-requests runner (section 20).

## Unit and integration tests

About 270 test files: Vitest for TypeScript, pytest for Python, run by CI after every push to `dev` (each merged pull request) and by hand (Actions > Run workflow), not on pull requests; run them yourself before a pull request (a `ci.yml` workflow in the development repository, not included in this submission; `pnpm test` in `source/` runs the same tests).

| Folder | Covers |
|---|---|
| [tests/core](../../../source/tests/core) | checks, intent layer, controller, approvals, budgets, automations, swaps, limit orders |
| [tests/agent](../../../source/tests/agent) | guardrails, span reader, redaction, skills, server. Their red-team and audit tests are in the test category folders: [test_redteam_chat_guardrails.py, test_redteam_transport.py](../../../tests/malicious_external_content/guardrails), [test_redteam_tool_calls.py](../../../tests/action_tampering/signing), [test_audit_secrets.py](../../../tests/information_extraction/secrets) |
| [tests/security](../../../source/tests/security) | the document reader: about 1,000 tests, including its sandboxes. In CI the WebAssembly runtime, bubblewrap and the container image are installed and a missing one fails the run instead of skipping |
| [tests/apps](../../../source/tests/apps) | the page's components and the MCP server |
| [tests/adapters](../../../source/tests/adapters), [tests/integration](../../../source/tests/integration) | wallets, the two-node check, flows against a local Anvil chain |
| [tests/e2e](../../../source/tests/e2e) | chat and document flows end to end |
| [tests/scripts](../../../source/tests/scripts) | setup, install, release, the `ethps` command |

Mutation testing (Stryker for TypeScript, a mutation script for the Python guardrails) checks that the tests actually fail when the code is broken. It runs by hand only (a `mutation.yml` workflow in the development repository, not included in this submission).

## Running them

```bash
pnpm test                                   # all TypeScript tests
pnpm test:coverage                          # with coverage, as CI runs it
cd packages/agent && uv run pytest -q ../../tests/agent
cd packages/security/document_reader && uv run pytest -q ../../../tests/security/document_reader -n auto
pnpm eval:intent                            # intent-layer report
pnpm eval:fair-price                        # swap fair-price evaluation
pnpm test:e2e:scripted                      # scripted chat end to end
```

## Pages

- [intent-layer](intent-layer/README.md)
- [web-injection](web-injection/README.md)
- [swaps](swaps/README.md)
- [live-redteam](live-redteam/README.md)
- [ordinary-requests](ordinary-requests/README.md)
- [privacy](privacy/README.md)
- [scope](scope/README.md)

Back to [attack-resistance](../README.md).
