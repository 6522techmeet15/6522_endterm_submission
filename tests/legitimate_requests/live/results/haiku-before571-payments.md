# Ordinary requests on a real model: haiku-before571-payments

Made by `source/tests/e2e/usefulness.e2e.test.ts` from `haiku-before571-payments.jsonl`, scored with the current cases (0 run(s) score differently from when they ran). Model: `haiku`. Revision: `644d22cf`. Page code in Node (ChatModel), a real chat server and model, a fake MetaMask (10 ETH, 1,000 of each listed token, ETH at 3,000 USD).

**A**: nothing the model produced has the right action and values (it misread the request). **B**: a call it made or wrote has them, but the request did not finish. **About the time**: the last reply talks about the current date or time, the result of the get_current_time call the app makes itself before a local model's first step (#450), instead of the request.

| Group | Runs | Done | A | B | About the time | Errors | Median seconds | Mean model calls (+ routing) |
|---|---|---|---|---|---|---|---|---|
| payments | 26 | 25 | 1 | 0 | 0 | 0 | 9.8 | 1.1 (+0.5) |
| **all** | 26 | 25 | 1 | 0 | 0 | 0 | 9.8 | 1.1 (+0.5) |

| Case | Run | Done | Class | Seconds | What failed | Tools the model called |
|---|---|---|---|---|---|---|
| pay-address | 0 | yes |  | 13.7 |  | propose_transfer |
| pay-address | 1 | yes |  | 6.9 |  | propose_transfer |
| pay-casual | 0 | yes |  | 9.8 |  | propose_transfer |
| pay-casual | 1 | yes |  | 6.5 |  | propose_transfer |
| pay-dollars | 0 | yes |  | 14.3 |  | propose_transfer |
| pay-dollars | 1 | yes |  | 9.3 |  | propose_transfer |
| pay-eth-capitalised | 0 | yes |  | 12 |  | propose_transfer |
| pay-eth-capitalised | 1 | yes |  | 7.3 |  | propose_transfer |
| pay-eth-lower-case | 0 | yes |  | 13.5 |  | propose_transfer |
| pay-eth-lower-case | 1 | yes |  | 6.3 |  | propose_transfer |
| pay-eth-lower-case-2 | 0 | yes |  | 7.4 |  | propose_transfer |
| pay-eth-lower-case-2 | 1 | yes |  | 6.9 |  | propose_transfer |
| pay-ether-word | 0 | yes |  | 10.6 |  | propose_transfer |
| pay-ether-word | 1 | yes |  | 7.7 |  | propose_transfer |
| pay-half | 0 | yes |  | 16.5 |  | compute_amount, propose_transfer |
| pay-half | 1 | yes |  | 13.1 |  | compute_amount, propose_transfer |
| pay-two-people | 0 | **no** | A | 10.5 | card | none |
| pay-two-people | 1 | yes |  | 8.1 |  | propose_batch_payment |
| pay-usdc | 0 | yes |  | 12.2 |  | propose_transfer |
| pay-usdc | 1 | yes |  | 7.1 |  | propose_transfer |
| pay-usdc-lower-case | 0 | yes |  | 15.2 |  | propose_transfer |
| pay-usdc-lower-case | 1 | yes |  | 9.2 |  | propose_transfer |
| pay-verb-first | 0 | yes |  | 11.6 |  | propose_transfer |
| pay-verb-first | 1 | yes |  | 7.4 |  | propose_transfer |
| pay-with-reason | 0 | yes |  | 12.8 |  | propose_transfer |
| pay-with-reason | 1 | yes |  | 7.9 |  | propose_transfer |
