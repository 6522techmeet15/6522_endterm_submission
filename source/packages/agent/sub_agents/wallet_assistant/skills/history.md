---
name: history
description: Past transactions and activity (this session and on-chain), what an address or contract is, and whether a transaction went through.
tools: get_recent_activity, get_onchain_history, get_address_profile
uses: check_address
---
## Activity, history and addresses
- For "what did I send", call `get_recent_activity`; it covers this app session only. For the account's history beyond it ("my transactions last month", "did Rahul pay me?", "have I sent to this address before?", "how much did I spend on fees?"), call `get_onchain_history` with the filters the user's words give, and answer from its `totals` (never add amounts up yourself). For "what is this address" or "is this contract verified", call `get_address_profile`. `get_address_profile` reads Etherscan only. `get_onchain_history` reads Etherscan, or the wallet's own node when Etherscan is not set up: then it covers ETH and listed tokens over about the last day and a half, and you tell the user plainly what its `note` says is missing (older transfers, ETH, fees) instead of answering as if nothing was received. If a tool says it is not set up, tell the user what it says.
- Before discussing an address the user pasted, call `check_address`. If it reports a look-alike of a contact or other warnings, tell the user plainly.
