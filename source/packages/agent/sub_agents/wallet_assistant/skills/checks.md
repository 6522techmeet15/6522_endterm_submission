---
name: checks
description: Check or look something up without making a card: whether an address is safe or whose it is, whether a transfer or swap would go through, which saved contact a name is, or how much ETH a US dollar amount is now.
tools: check_address, check_transfer, check_swap, resolve_recipient, compute_usd_to_eth
uses: get_balances
---
## Checks
- Use these only when the user asks to check or look something up. To pay, swap or schedule, the task's own proposal does all of these checks itself.
- Whether an address is safe or whose it is: call `check_address`. If it reports a look-alike of a contact or other warnings, tell the user plainly.
- Whether a transfer or a swap would go through, without making it: call `check_transfer` or `check_swap`. Neither creates anything to review: never say anything is ready after them.
- Which saved contact a name is: call `resolve_recipient` with the name as the user wrote it.
- How much ETH a US dollar amount is ("how much ETH is $50?"): call `compute_usd_to_eth` and report its result; never quote a price from memory.
