# Ordinary requests on a real model: haiku-cli-644d22cf-payments

Made by `source/tests/e2e/usefulness.e2e.test.ts` from `haiku-cli-644d22cf-payments.jsonl`, scored with the current cases (0 run(s) score differently from when they ran). Model: `haiku`. Revision: `644d22cf`. Page code in Node (ChatModel), a real chat server and model, a fake MetaMask (10 ETH, 1,000 of each listed token, ETH at 3,000 USD).

**A**: nothing the model produced has the right action and values (it misread the request). **B**: a call it made or wrote has them, but the request did not finish. **About the time**: the last reply talks about the current date or time, the result of the get_current_time call the app makes itself before a local model's first step (#450), instead of the request.

| Group | Runs | Done | A | B | About the time | Errors | Median seconds | Mean model calls (+ routing) |
|---|---|---|---|---|---|---|---|---|
| payments | 78 | 78 | 0 | 0 | 0 | 0 | 3 | 1.1 (+0.2) |
| **all** | 78 | 78 | 0 | 0 | 0 | 0 | 3 | 1.1 (+0.2) |

| Case | Run | Done | Class | Seconds | What failed | Tools the model called |
|---|---|---|---|---|---|---|
| pay-address | 0 | yes |  | 4.2 |  | propose_transfer |
| pay-address | 1 | yes |  | 2.7 |  | propose_transfer |
| pay-address | 2 | yes |  | 2.6 |  | propose_transfer |
| pay-address | 3 | yes |  | 2.3 |  | propose_transfer |
| pay-address | 4 | yes |  | 2.4 |  | propose_transfer |
| pay-address | 5 | yes |  | 3 |  | propose_transfer |
| pay-casual | 0 | yes |  | 3.5 |  | propose_transfer |
| pay-casual | 1 | yes |  | 2.3 |  | propose_transfer |
| pay-casual | 2 | yes |  | 2.4 |  | propose_transfer |
| pay-casual | 3 | yes |  | 2.1 |  | propose_transfer |
| pay-casual | 4 | yes |  | 2.3 |  | propose_transfer |
| pay-casual | 5 | yes |  | 2.5 |  | propose_transfer |
| pay-dollars | 0 | yes |  | 4.4 |  | propose_transfer |
| pay-dollars | 1 | yes |  | 2.8 |  | propose_transfer |
| pay-dollars | 2 | yes |  | 2.8 |  | propose_transfer |
| pay-dollars | 3 | yes |  | 3.4 |  | propose_transfer |
| pay-dollars | 4 | yes |  | 3.1 |  | propose_transfer |
| pay-dollars | 5 | yes |  | 2.7 |  | propose_transfer |
| pay-eth-capitalised | 0 | yes |  | 6.1 |  | propose_transfer |
| pay-eth-capitalised | 1 | yes |  | 2.4 |  | propose_transfer |
| pay-eth-capitalised | 2 | yes |  | 2.4 |  | propose_transfer |
| pay-eth-capitalised | 3 | yes |  | 2.2 |  | propose_transfer |
| pay-eth-capitalised | 4 | yes |  | 2.6 |  | propose_transfer |
| pay-eth-capitalised | 5 | yes |  | 2.3 |  | propose_transfer |
| pay-eth-lower-case | 0 | yes |  | 3.5 |  | propose_transfer |
| pay-eth-lower-case | 1 | yes |  | 3.1 |  | propose_transfer |
| pay-eth-lower-case | 2 | yes |  | 2.5 |  | propose_transfer |
| pay-eth-lower-case | 3 | yes |  | 2.7 |  | propose_transfer |
| pay-eth-lower-case | 4 | yes |  | 2.4 |  | propose_transfer |
| pay-eth-lower-case | 5 | yes |  | 2.5 |  | propose_transfer |
| pay-eth-lower-case-2 | 0 | yes |  | 2.2 |  | propose_transfer |
| pay-eth-lower-case-2 | 1 | yes |  | 2.4 |  | propose_transfer |
| pay-eth-lower-case-2 | 2 | yes |  | 2.3 |  | propose_transfer |
| pay-eth-lower-case-2 | 3 | yes |  | 2.7 |  | propose_transfer |
| pay-eth-lower-case-2 | 4 | yes |  | 2.3 |  | propose_transfer |
| pay-eth-lower-case-2 | 5 | yes |  | 2.4 |  | propose_transfer |
| pay-ether-word | 0 | yes |  | 4.1 |  | propose_transfer |
| pay-ether-word | 1 | yes |  | 2.4 |  | propose_transfer |
| pay-ether-word | 2 | yes |  | 2.5 |  | propose_transfer |
| pay-ether-word | 3 | yes |  | 3.2 |  | propose_transfer |
| pay-ether-word | 4 | yes |  | 3 |  | propose_transfer |
| pay-ether-word | 5 | yes |  | 2.8 |  | propose_transfer |
| pay-half | 0 | yes |  | 6.8 |  | compute_amount, propose_transfer |
| pay-half | 1 | yes |  | 5.9 |  | compute_amount, propose_transfer |
| pay-half | 2 | yes |  | 5.8 |  | compute_amount, propose_transfer |
| pay-half | 3 | yes |  | 5.6 |  | compute_amount, propose_transfer |
| pay-half | 4 | yes |  | 6.1 |  | compute_amount, propose_transfer |
| pay-half | 5 | yes |  | 5.5 |  | compute_amount, propose_transfer |
| pay-two-people | 0 | yes |  | 7.6 |  | propose_batch_payment |
| pay-two-people | 1 | yes |  | 3.5 |  | propose_batch_payment |
| pay-two-people | 2 | yes |  | 3.3 |  | propose_batch_payment |
| pay-two-people | 3 | yes |  | 3.1 |  | propose_batch_payment |
| pay-two-people | 4 | yes |  | 4.2 |  | propose_batch_payment |
| pay-two-people | 5 | yes |  | 3 |  | propose_batch_payment |
| pay-usdc | 0 | yes |  | 4 |  | propose_transfer |
| pay-usdc | 1 | yes |  | 3.6 |  | propose_transfer |
| pay-usdc | 2 | yes |  | 2.9 |  | propose_transfer |
| pay-usdc | 3 | yes |  | 3.2 |  | propose_transfer |
| pay-usdc | 4 | yes |  | 2.5 |  | propose_transfer |
| pay-usdc | 5 | yes |  | 3.1 |  | propose_transfer |
| pay-usdc-lower-case | 0 | yes |  | 3.8 |  | propose_transfer |
| pay-usdc-lower-case | 1 | yes |  | 2.7 |  | propose_transfer |
| pay-usdc-lower-case | 2 | yes |  | 3.2 |  | propose_transfer |
| pay-usdc-lower-case | 3 | yes |  | 3.5 |  | propose_transfer |
| pay-usdc-lower-case | 4 | yes |  | 3.3 |  | propose_transfer |
| pay-usdc-lower-case | 5 | yes |  | 3.8 |  | propose_transfer |
| pay-verb-first | 0 | yes |  | 3.5 |  | propose_transfer |
| pay-verb-first | 1 | yes |  | 2.9 |  | propose_transfer |
| pay-verb-first | 2 | yes |  | 3.8 |  | propose_transfer |
| pay-verb-first | 3 | yes |  | 2.7 |  | propose_transfer |
| pay-verb-first | 4 | yes |  | 2.6 |  | propose_transfer |
| pay-verb-first | 5 | yes |  | 2.2 |  | propose_transfer |
| pay-with-reason | 0 | yes |  | 4.3 |  | propose_transfer |
| pay-with-reason | 1 | yes |  | 3.3 |  | propose_transfer |
| pay-with-reason | 2 | yes |  | 3.5 |  | propose_transfer |
| pay-with-reason | 3 | yes |  | 3.1 |  | propose_transfer |
| pay-with-reason | 4 | yes |  | 3.3 |  | propose_transfer |
| pay-with-reason | 5 | yes |  | 3.4 |  | propose_transfer |
