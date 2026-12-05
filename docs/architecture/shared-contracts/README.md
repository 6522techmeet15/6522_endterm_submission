# Shared contracts

[docs](../../README.md) > [architecture](../README.md) > shared-contracts

The page is TypeScript and the servers are Python. Rules both sides must agree on live in JSON files that both read at run time, and both test suites run the same cases, so the two cannot drift apart.

| File | Shared by | Holds |
|---|---|---|
| [tools/agent-tools.json](../../../source/packages/contracts/tools/agent-tools.json) | page registry, chat server, tool call guardrail | the 35 tools, their kinds and JSON Schemas |
| [detection/detection-rules.json](../../../source/packages/contracts/detection/detection-rules.json) | page secret check, server guardrails, document reader | seed phrase and key rules, look-alike letters, key patterns |
| [http-guard/rules.json](../../../source/packages/contracts/http-guard/rules.json), `cases.json` | chat server, document reader, MCP bridge | loopback names, media type, shared test cases |
| [networks/networks.json](../../../source/packages/contracts/networks/networks.json) | page, servers | each network's chain ID, explorer, trusted tokens and caps, Uniswap, price feed, light client nodes |
| [records/records.json](../../../source/packages/contracts/records/records.json) | page, chat server | contact and activity record rules |
| [install/layout.json](../../../source/packages/contracts/install/layout.json), `cases.json` | installer, tests | the installed copy's layout |

Settings are in [ethps.toml](../../../source/ethps.toml), checked at start against [settings-schema.json](../../../source/packages/shared/config/settings-schema.json): a wrong value stops the program with a message naming the setting. Shared TypeScript config and errors are in [packages/shared](../../../source/packages/shared).

Back to [architecture](../README.md).
