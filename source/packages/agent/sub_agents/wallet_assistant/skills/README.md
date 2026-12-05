# The wallet assistant's skills

The chat model's instructions, one Markdown file per task. This README is not loaded.

**Why.** The old single system prompt (about 6,600 tokens) plus all 34 tool specs (about 10,200) came to
about 16,800 tokens before the user's message, twice the local window of 8192 tokens that `ethps.toml`
set by default then (it is now 16384: one request with its skills was still about 10,000). With skills, a call carries the two always-loaded files and only the skills its request
needs, and offers only those skills' tools.

**How a user message is answered.**
1. **Routing call.** `router.md`, with the list of skills filled in from each file's `description`, and the
   user's request (their messages and the assistant's questions between them; never tool results). The
   model answers with skill names: several for a message that asks for several things, `none` for a
   greeting or a general question, `refusal` for an off-topic message. One call per user message: the
   answer is remembered for the later steps of that request.
2. **Answer call.** `instructions.md` and `security.md` (`always: true`), the agent's fixed rules
   (`agent_core/untrusted.py`), then the chosen skills in file-name order, with only their tools. With
   `refusal`, `refusal.md` and no tools at all.

Besides the router's choice, `documents.md` and `hidden_values.md` come in whenever the chat holds the tags
the app writes for them (`<document`, `<link`, `<pasted`, the placeholders such as `<AMT_1>`), and a skill
whose tool was used earlier in the request stays. If the model still lacks a skill, it calls `load_skill`;
the agent asks it again with that skill, and does the same when it calls a tool of a skill not loaded.
`load_skill` never reaches the browser.

**On a local model** (Ollama or llama-server on this machine: a fixed window, `model.local.ctx_size`), two
more things happen when a call would not fit; hosted models never get them (`agent_core/window.py`):
- **One part at a time.** A request whose task skills do not fit together is done one skill per step, in
  the order the router listed them, with a short note saying which part this is. A part is done once one
  of its proposal tools succeeded (for a skill with none, once one of its tools answered).
- **Oldest turns left out.** Whole turns are dropped from the start of the chat until the call fits; the
  current request always stays.

Choosing skills only saves tokens: it is **not** a security check. Security rules that hold for every task
belong in `security.md`, never only in a task skill. The guardrails and the access layer check every tool
call whatever was loaded.

**Header.** See the docstring of `agent_core/skills.py`. In short:

```
---
name: swaps                      # snake_case, unique
description: Swap one token ...  # what the router and load_skill read: say when to pick it
tools: propose_swap, check_swap  # tools this skill owns: every tool has exactly one skill
uses: get_balances               # other skills' tools it also needs
route: no                        # optional: "no" = never offered to the router; "refusal" = the off-topic skill
context_triggers: <document      # optional: app-written tags that load it from anywhere in the chat
---
```

**Changing them.** Keep a rule in the skill whose tools it is about, so it is there whenever those tools are
offered. A new tool must be added to exactly one skill's `tools`, or the agent fails to start. A new skill
needs a `description` that tells the router when to pick it. Run `uv run pytest ../../tests/agent/test_skills.py`
from `packages/agent`.
