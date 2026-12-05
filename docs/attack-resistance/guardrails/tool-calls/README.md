# Tool calls

[docs](../../../README.md) > [attack-resistance](../../README.md) > [guardrails](../README.md) > tool-calls

The wallet tools run in the page, which parses every argument with zod and checks where each value came from. The chat server applies the same rule one step earlier, so a tool call the model was tricked into never leaves the server ([tool_calls.py](../../../../source/packages/agent/llm_guardrails/tool_calls.py)).

| Check | What it does |
|---|---|
| Allow-list | only tools this agent declares, matched by exact name |
| Schema | a proposal's arguments must match the tool's JSON Schema from [agent-tools.json](../../../../source/packages/contracts/tools/agent-tools.json), the same file the page uses, with no extra keys. A schema keyword the validator does not know stops the server at start rather than passing unchecked |
| Rate | at most 10 tool calls and 5 proposals per model step, never the same proposal twice in one step |
| Kind | a proposal must be of a kind the user asked for in their own words. A question about balances cannot end in a panic-button card because a token name said so |

Honest slips (a date in another format, a missing argument) are sent back to the model to correct instead of blocking the whole step, so small models can still finish legitimate tasks. A call the page refused with such an error is offered once more, with only that tool. An `amount` with words and no number ("some ETH", or the unit alone) passes as no amount, and the page asks how much; a malformed number is refused. An error that needs the user's choice (`USER_CHOICE_NEEDED`, such as a month named alone) is not sent back for the model to correct.

## In the page

The page then checks again with zod, resolves names only through the address book and tokens only through the trusted list, and runs every [check](../../../intent-and-signing/checks/README.md). The tools themselves have no way to approve or sign: see [explain, prepare, sign](../../../intent-and-signing/README.md#explain-prepare-sign).

## Per chat turn

At most 4 tool rounds per turn (`agent.max_tool_rounds`). After the last one, one more request offers only proposals and questions (`propose_*`, `ask_clarification`; the chat server drops a call to any other tool), so a model that spent its rounds on look-ups can still make its card instead of writing it as text; then tools are turned off and the model must answer ([chat-loop.ts](../../../../source/apps/web/src/features/chat/lib/chat-loop.ts), [agent.py](../../../../source/packages/agent/agent_core/agent.py) `finishing_tool`). A step whose calls all leave a card or a question for the user ends the turn there: the card is the reply, with or without the model's words.

Back to [guardrails](../README.md).
