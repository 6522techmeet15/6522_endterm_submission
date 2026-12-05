# User intent and signing permissions

[docs](../README.md) > intent-and-signing

ETHPS has to do two things that pull against each other: carry out what you asked for, and never sign anything you did not ask for. Refusing everything would be safe and useless. So every proposal passes through layers that each answer one question, and only a proposal that passes all of them reaches your wallet.

## The layers

```
 model proposes ──▶ tool call check ──▶ deterministic checks ──▶ intent layer ──▶ review card ──▶ wallet
   (reads, asks,      (server: allowed      (page: address,          (page: did the     (your click,    (your second
    proposes)          tool? valid args?)    limits, balance,         user give these    bound to a      confirmation;
                                             network, token list)     values? meant      digest)         then a compare
                                                                      it now?)                           of what was sent)
```

| Question | Answered by | Page |
|---|---|---|
| What does the user want? Is something missing? | the model, with skills and `ask_clarification` | [understanding-requests](understanding-requests/README.md) |
| Is this proposal safe and allowed at all? | 65 deterministic checks | [checks](checks/README.md) |
| Is it inside the user's limits? | per-payment limits, daily and weekly budgets, the rejection pause | [limits-and-budgets](limits-and-budgets/README.md) |
| Did these values come from the user? Did they mean this payment, now? | the intent layer and the intent judge | [intent-layer](intent-layer/README.md) |
| Did the user approve exactly this? | the review card, its digest and ticks, the wallet's own screen | [approval-flow](approval-flow/README.md) |
| What may happen later without a click? | on-chain permissions the user signed, plus ETHPS's own rules | [ongoing-permissions](ongoing-permissions/README.md) |
| What does each signature actually allow? | | [signatures](signatures/README.md) |

## Explain, prepare, sign

The problem statement asks the system to tell these apart. In ETHPS they are different tools, and the model has only the first two:

| Step | Tools | What happens | Who can do it |
|---|---|---|---|
| **Explain** | `read_only` tools: balances, history, fees, address checks, permissions, order status | reads only; nothing is created | the model |
| **Prepare** | `check_transfer`, `check_swap` (a preview, nothing created); `propose_*` (a card that waits for the user) | a proposal is built by code and checked | the model, or the user in the Direct form |
| **Sign** | none. There is no tool for it | the page's own Proceed button, then the wallet | only the user |

Each tool's kind is fixed in [agent-tools.json](../../source/packages/contracts/tools/agent-tools.json) (`read_only`, `check`, `proposal`). The access controller has two separate ports: the agent port only reads and proposes, and approving and sending exist only on the page's own port, which no tool reaches ([sending.ts](../../source/packages/core/controller/sending.ts)).

## What it must also do

Complete real tasks. The intent layer's measured results include legitimate requests next to attacks, and the measured over-blocking is in [failure_analysis.md](../failure_analysis.md).
