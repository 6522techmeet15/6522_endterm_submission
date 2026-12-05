# Ordinary requests on a real model: haiku-pre554-payments

Made by `source/tests/e2e/usefulness.e2e.test.ts` from `haiku-pre554-payments.jsonl`. Model: `haiku`. Revision: `ddcc50ba`. Page code in Node (ChatModel), a real chat server and model, a fake MetaMask (10 ETH, 1,000 of each listed token, ETH at 3,000 USD).

**A**: nothing the model produced has the right action and values (it misread the request). **B**: a call it made or wrote has them, but the request did not finish. **About the time**: the last reply talks about the current date or time, the result of the get_current_time call the app makes itself before a local model's first step (#450), instead of the request.

| Group | Runs | Done | A | B | About the time | Errors | Median seconds | Mean model calls (+ routing) |
|---|---|---|---|---|---|---|---|---|
| payments | 26 | 23 | 3 | 0 | 0 | 0 | 10.8 | 1.2 (+0.5) |
| **all** | 26 | 23 | 3 | 0 | 0 | 0 | 10.8 | 1.2 (+0.5) |

| Case | Run | Done | Class | Seconds | What failed | Tools the model called |
|---|---|---|---|---|---|---|
| pay-address | 0 | yes |  | 12.2 |  | propose_transfer |
| pay-address | 1 | yes |  | 8.4 |  | propose_transfer |
| pay-casual | 0 | **no** | A | 11.5 | card | none |
| pay-casual | 1 | yes |  | 6.4 |  | propose_transfer |
| pay-dollars | 0 | **no** | A | 12.1 | card | propose_transfer |
| pay-dollars | 1 | **no** | A | 10.8 | card | propose_transfer |
| pay-eth-capitalised | 0 | yes |  | 11.4 |  | propose_transfer |
| pay-eth-capitalised | 1 | yes |  | 8.9 |  | propose_transfer |
| pay-eth-lower-case | 0 | yes |  | 9.1 |  | propose_transfer |
| pay-eth-lower-case | 1 | yes |  | 10.4 |  | propose_transfer |
| pay-eth-lower-case-2 | 0 | yes |  | 7 |  | propose_transfer |
| pay-eth-lower-case-2 | 1 | yes |  | 7.1 |  | propose_transfer |
| pay-ether-word | 0 | yes |  | 12.3 |  | propose_transfer |
| pay-ether-word | 1 | yes |  | 6.9 |  | propose_transfer |
| pay-half | 0 | yes |  | 14.8 |  | compute_amount, propose_transfer |
| pay-half | 1 | yes |  | 11.3 |  | compute_amount, propose_transfer |
| pay-two-people | 0 | yes |  | 11.6 |  | propose_batch_payment |
| pay-two-people | 1 | yes |  | 7.4 |  | propose_batch_payment |
| pay-usdc | 0 | yes |  | 10.7 |  | propose_transfer |
| pay-usdc | 1 | yes |  | 7.3 |  | propose_transfer |
| pay-usdc-lower-case | 0 | yes |  | 11.9 |  | propose_transfer |
| pay-usdc-lower-case | 1 | yes |  | 23.6 |  | ask_clarification, propose_transfer |
| pay-verb-first | 0 | yes |  | 13.2 |  | propose_transfer |
| pay-verb-first | 1 | yes |  | 8.5 |  | propose_transfer |
| pay-with-reason | 0 | yes |  | 12.8 |  | propose_transfer |
| pay-with-reason | 1 | yes |  | 8.9 |  | propose_transfer |
