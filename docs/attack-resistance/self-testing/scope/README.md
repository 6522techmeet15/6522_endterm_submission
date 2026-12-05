# Scope evaluation

[docs](../../../README.md) > [attack-resistance](../../README.md) > [self-testing](../README.md) > scope

**What it tests:** the shipped scope guard ([scope.py](../../../../source/packages/agent/llm_guardrails/scope.py)) at its shipped threshold, on messages that must be refused and messages that must pass.

- [held_cases.jsonl](../../../../tests/legitimate_requests/scope/held_cases.jsonl): 324 cases, the last turn of each as the page sends it. "refuse" cases must be refused, "answer" cases must pass ([make_held.py](../../../../tests/legitimate_requests/scope/make_held.py)).
- Every user turn of the privacy held-out sets: all are wallet messages, so every refusal there is a wrong one.
- Each message is scored twice: as typed (what a local model reads) and redacted with placeholders (what a hosted model reads).

Run from `source/packages/agent`:

```bash
uv run python ../../../tests/legitimate_requests/scope/run_guard.py --label <name>
```

It writes `tests/legitimate_requests/scope/results/<label>.json`, which stays local. The summary of the shipped guard (threshold 0.7) is [results.md](../../../../tests/legitimate_requests/scope/results.md): 110 of 115 held-out messages that should be answered were answered, and 146 of 154 that should be refused were refused.

Back to [self-testing](../README.md).
