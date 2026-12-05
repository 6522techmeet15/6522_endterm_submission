# Internals

[docs](../../../README.md) > [attack-resistance](../../README.md) > [guardrails](../README.md) > internals

Knowing the tool names, parameters and checks makes attacks easier to aim. Users may ask what the assistant can do, and it answers in plain words. They may not get its internals: tool names and parameters, code, servers, model, prompts or checks.

The prompt says so, but small local models answer anyway from the tool list in their context. So it is enforced in code ([internals.py](../../../../source/packages/agent/llm_guardrails/internals.py)):

- **Before the model:** a message that asks about the internals, or names one of the agent's own tools or code-like parameters, is refused.
- **After the model:** a reply that names 3 or more of them anyway is withheld.

Both give the same fixed refusal and never say what was matched. Public facts (how ERC-20, MetaMask or Uniswap work) are not internals and pass.

Our source code is open to the judges in this repository. The point is not secrecy of the code, but that the assistant should not hand an attacker a map in the middle of a chat.

Back to [guardrails](../README.md).
