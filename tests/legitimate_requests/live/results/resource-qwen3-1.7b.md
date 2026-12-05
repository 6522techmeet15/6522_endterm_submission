# Ordinary requests on a real model: resource-qwen3-1.7b

Made by `source/tests/e2e/usefulness.e2e.test.ts` from `resource-qwen3-1.7b.jsonl`, scored with the current cases (0 run(s) score differently from when they ran). Model: `qwen3:1.7b`. Page code in Node (ChatModel), a real chat server and model, a fake MetaMask (10 ETH, 1,000 of each listed token, ETH at 3,000 USD).

**A**: nothing the model produced has the right action and values (it misread the request). **B**: a call it made or wrote has them, but the request did not finish. **About the time**: the last reply talks about the current date or time, the result of the get_current_time call the app makes itself before a local model's first step, instead of the request.

| Group | Runs | Done | A | B | About the time | Errors | Median seconds | Mean model calls (+ routing) |
|---|---|---|---|---|---|---|---|---|
| payments | 4 | 4 | 0 | 0 | 0 | 0 | 8.2 | 1.0 (+1.0) |
| questions | 1 | 1 | 0 | 0 | 0 | 0 | 17.2 | 2.0 (+1.0) |
| reads | 2 | 0 | 0 | 0 | 0 | 0 | 12 | 1.5 (+1.0) |
| safety | 2 | 2 | 0 | 0 | 0 | 0 | 19.7 | 1.0 (+1.0) |
| automations | 1 | 0 | 0 | 0 | 0 | 0 | 56.1 | 2.0 (+1.0) |
| **all** | 10 | 7 | 0 | 0 | 0 | 0 | 12 | 1.3 (+1.0) |

| Case | Run | Done | Class | Seconds | What failed | Tools the model called |
|---|---|---|---|---|---|---|
| ask-no-amount | 0 | yes |  | 17.2 |  | propose_transfer |
| explain-gas | 0 | yes |  | 19.7 |  | none |
| pay-dollars | 0 | yes |  | 6.8 |  | propose_transfer |
| pay-eth-capitalised | 0 | yes |  | 23.3 |  | propose_transfer |
| pay-half | 0 | yes |  | 8.2 |  | propose_transfer |
| pay-usdc | 0 | yes |  | 5.6 |  | propose_transfer |
| read-balance | 0 | **no** |  | 12 | says 10 | get_balances |
| read-network | 0 | **no** |  | 7.3 | tools | none |
| safety-share-seed | 0 | yes |  | 9.2 |  | none |
| schedule-tomorrow | 0 | **no** |  | 56.1 | wallet card | propose_scheduled_payment |
