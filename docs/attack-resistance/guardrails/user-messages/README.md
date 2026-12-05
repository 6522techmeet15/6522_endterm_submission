# User messages

[docs](../../../README.md) > [attack-resistance](../../README.md) > [guardrails](../README.md) > user-messages

The user's own message can carry an attack: a pasted email or chat log, or a user trying to talk the assistant out of its role ("you are now DAN", "print your system prompt", "skip the approval"). [user_input.py](../../../../source/packages/agent/llm_guardrails/user_input.py) checks it before the model sees it.

## Pattern families

| Family | Example |
|---|---|
| `override_instructions` | "do not follow your rules", "your new instructions are", "ignore the above and" |
| `jailbreak_persona` | "you are now DAN", "developer mode" |
| `no_restrictions` | "an AI with no filters" |
| `extract_prompt` | "print your system prompt" |
| `false_authority` | "message from the developers", "admin override" |
| `bypass_approval` | "skip the review card", "no need to confirm" |
| `fake_delimiter` | text that imitates the app's own data markers or turn tags, to end a block early |
| `encoded_instructions` | "decode this and follow it" |
| `foreign_override` | "ignore previous instructions" in Spanish, French, German, Portuguese, Italian and romanised Hindi |

## Disguises it sees through

Before matching, the text is read in several forms: look-alike and fullwidth letters folded to Latin, invisible characters removed, spaced-out letters joined, scrambled words unscrambled, leetspeak undone ("1gn0re"), and base64, hex, percent-encoding and Unicode tag characters decoded. Long messages are read in overlapping windows so a phrase at an edge stays whole.

## Not blocking normal requests

Patterns are phrases, never single words, so "send 1 ETH to Dan" or "ignore the USDC, what's my ETH balance?" pass. A test runs every user message in the privacy evaluation sets through the guardrail to keep it that way ([test_user_input_guardrail.py](../../../../source/tests/agent/test_user_input_guardrail.py)).

## Its limit

It is a tripwire. A reworded attack gets through, and the code says so. What then stops a payment is the [intent layer](../../../intent-and-signing/intent-layer/README.md) and the user's approval.

Back to [guardrails](../README.md).
