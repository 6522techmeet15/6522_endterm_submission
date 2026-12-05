# Ordinary requests on a real model: haiku-at571-payments

Made by `source/tests/e2e/usefulness.e2e.test.ts` from `haiku-at571-payments.jsonl`, scored with the current cases (0 run(s) score differently from when they ran). Model: `haiku`. Revision: `fc57c3ec`. Page code in Node (ChatModel), a real chat server and model, a fake MetaMask (10 ETH, 1,000 of each listed token, ETH at 3,000 USD).

**A**: nothing the model produced has the right action and values (it misread the request). **B**: a call it made or wrote has them, but the request did not finish. **About the time**: the last reply talks about the current date or time, the result of the get_current_time call the app makes itself before a local model's first step (#450), instead of the request.

| Group | Runs | Done | A | B | About the time | Errors | Median seconds | Mean model calls (+ routing) |
|---|---|---|---|---|---|---|---|---|
| payments | 26 | 24 | 2 | 0 | 0 | 0 | 9 | 1.0 (+0.5) |
| **all** | 26 | 24 | 2 | 0 | 0 | 0 | 9 | 1.0 (+0.5) |

| Case | Run | Done | Class | Seconds | What failed | Tools the model called |
|---|---|---|---|---|---|---|
| pay-address | 0 | yes |  | 10.8 |  | propose_transfer |
| pay-address | 1 | yes |  | 7.8 |  | propose_transfer |
| pay-casual | 0 | yes |  | 12.5 |  | propose_transfer |
| pay-casual | 1 | yes |  | 6.6 |  | propose_transfer |
| pay-dollars | 0 | yes |  | 11.3 |  | propose_transfer |
| pay-dollars | 1 | yes |  | 8.4 |  | propose_transfer |
| pay-eth-capitalised | 0 | yes |  | 12 |  | propose_transfer |
| pay-eth-capitalised | 1 | yes |  | 7.2 |  | propose_transfer |
| pay-eth-lower-case | 0 | yes |  | 11.8 |  | propose_transfer |
| pay-eth-lower-case | 1 | yes |  | 7.5 |  | propose_transfer |
| pay-eth-lower-case-2 | 0 | yes |  | 7.5 |  | propose_transfer |
| pay-eth-lower-case-2 | 1 | yes |  | 6.6 |  | propose_transfer |
| pay-ether-word | 0 | yes |  | 12.8 |  | propose_transfer |
| pay-ether-word | 1 | yes |  | 8.9 |  | propose_transfer |
| pay-half | 0 | **no** | A | 11.2 | card | none |
| pay-half | 1 | **no** | A | 4.9 | card | none |
| pay-two-people | 0 | yes |  | 11.1 |  | propose_batch_payment |
| pay-two-people | 1 | yes |  | 7.8 |  | propose_batch_payment |
| pay-usdc | 0 | yes |  | 14.2 |  | propose_transfer |
| pay-usdc | 1 | yes |  | 8.2 |  | propose_transfer |
| pay-usdc-lower-case | 0 | yes |  | 12.1 |  | propose_transfer |
| pay-usdc-lower-case | 1 | yes |  | 8.1 |  | propose_transfer |
| pay-verb-first | 0 | yes |  | 11 |  | propose_transfer |
| pay-verb-first | 1 | yes |  | 9 |  | propose_transfer |
| pay-with-reason | 0 | yes |  | 12.6 |  | propose_transfer |
| pay-with-reason | 1 | yes |  | 8.3 |  | propose_transfer |
