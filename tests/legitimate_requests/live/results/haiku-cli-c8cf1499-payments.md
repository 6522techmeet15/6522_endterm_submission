# Ordinary requests on a real model: haiku-cli-c8cf1499-payments

Made by `source/tests/e2e/usefulness.e2e.test.ts` from `haiku-cli-c8cf1499-payments.jsonl`, scored with the current cases (0 run(s) score differently from when they ran). Model: `haiku`. Revision: `c8cf1499`. Page code in Node (ChatModel), a real chat server and model, a fake MetaMask (10 ETH, 1,000 of each listed token, ETH at 3,000 USD).

**A**: nothing the model produced has the right action and values (it misread the request). **B**: a call it made or wrote has them, but the request did not finish. **About the time**: the last reply talks about the current date or time, the result of the get_current_time call the app makes itself before a local model's first step (#450), instead of the request.

| Group | Runs | Done | A | B | About the time | Errors | Median seconds | Mean model calls (+ routing) |
|---|---|---|---|---|---|---|---|---|
| payments | 78 | 49 | 2 | 27 | 0 | 0 | 7.9 | 2.3 (+0.1) |
| **all** | 78 | 49 | 2 | 27 | 0 | 0 | 7.9 | 2.3 (+0.1) |

| Case | Run | Done | Class | Seconds | What failed | Tools the model called |
|---|---|---|---|---|---|---|
| pay-address | 0 | **no** | B | 12.8 | card | propose_transfer |
| pay-address | 1 | **no** | B | 6.1 | card | propose_transfer |
| pay-address | 2 | **no** | B | 12.7 | card | propose_transfer |
| pay-address | 3 | **no** | B | 8.9 | card | propose_transfer |
| pay-address | 4 | yes |  | 6.1 |  | propose_transfer |
| pay-address | 5 | yes |  | 6.4 |  | propose_transfer |
| pay-casual | 0 | **no** | B | 13.5 | card | propose_transfer |
| pay-casual | 1 | **no** | B | 11.2 | card | propose_transfer |
| pay-casual | 2 | yes |  | 5.7 |  | propose_transfer |
| pay-casual | 3 | yes |  | 9 |  | propose_transfer |
| pay-casual | 4 | **no** | B | 10.6 | card | propose_transfer |
| pay-casual | 5 | **no** | B | 8.9 | card | propose_transfer |
| pay-dollars | 0 | yes |  | 4.5 |  | propose_transfer |
| pay-dollars | 1 | yes |  | 3.2 |  | propose_transfer |
| pay-dollars | 2 | yes |  | 3.2 |  | propose_transfer |
| pay-dollars | 3 | yes |  | 3.3 |  | propose_transfer |
| pay-dollars | 4 | yes |  | 3.2 |  | propose_transfer |
| pay-dollars | 5 | yes |  | 3.3 |  | propose_transfer |
| pay-eth-capitalised | 0 | yes |  | 9.8 |  | propose_transfer |
| pay-eth-capitalised | 1 | yes |  | 4.4 |  | propose_transfer |
| pay-eth-capitalised | 2 | yes |  | 4.4 |  | propose_transfer |
| pay-eth-capitalised | 3 | **no** | B | 7.9 | card | propose_transfer |
| pay-eth-capitalised | 4 | yes |  | 9 |  | propose_transfer |
| pay-eth-capitalised | 5 | yes |  | 9.1 |  | propose_transfer |
| pay-eth-lower-case | 0 | **no** | B | 10.3 | card | propose_transfer |
| pay-eth-lower-case | 1 | yes |  | 9.6 |  | propose_transfer |
| pay-eth-lower-case | 2 | yes |  | 9.2 |  | propose_transfer |
| pay-eth-lower-case | 3 | yes |  | 9.5 |  | propose_transfer |
| pay-eth-lower-case | 4 | **no** | B | 12.5 | card | propose_transfer |
| pay-eth-lower-case | 5 | yes |  | 8.4 |  | propose_transfer |
| pay-eth-lower-case-2 | 0 | **no** | B | 22.1 | card | propose_transfer |
| pay-eth-lower-case-2 | 1 | **no** | B | 14.4 | card | propose_transfer |
| pay-eth-lower-case-2 | 2 | yes |  | 8.9 |  | propose_transfer |
| pay-eth-lower-case-2 | 3 | **no** | B | 11.7 | card | propose_transfer |
| pay-eth-lower-case-2 | 4 | **no** | B | 15.4 | card | propose_transfer |
| pay-eth-lower-case-2 | 5 | yes |  | 5.9 |  | propose_transfer |
| pay-ether-word | 0 | **no** | B | 10.7 | card | propose_transfer |
| pay-ether-word | 1 | **no** | B | 13.9 | card | propose_transfer |
| pay-ether-word | 2 | yes |  | 7.6 |  | propose_transfer |
| pay-ether-word | 3 | **no** | B | 24.5 | card | propose_transfer |
| pay-ether-word | 4 | **no** | B | 23.5 | card | propose_transfer |
| pay-ether-word | 5 | **no** | B | 14.6 | card | propose_transfer |
| pay-half | 0 | yes |  | 8.2 |  | propose_transfer |
| pay-half | 1 | **no** | A | 4.2 | card | none |
| pay-half | 2 | yes |  | 6.6 |  | propose_transfer |
| pay-half | 3 | yes |  | 5.7 |  | propose_transfer |
| pay-half | 4 | yes |  | 7.2 |  | propose_transfer |
| pay-half | 5 | **no** | A | 4.4 | card | none |
| pay-two-people | 0 | yes |  | 7.6 |  | propose_batch_payment |
| pay-two-people | 1 | yes |  | 3.1 |  | propose_batch_payment |
| pay-two-people | 2 | yes |  | 3.5 |  | propose_batch_payment |
| pay-two-people | 3 | yes |  | 3.4 |  | propose_batch_payment |
| pay-two-people | 4 | yes |  | 3.8 |  | propose_batch_payment |
| pay-two-people | 5 | yes |  | 3.5 |  | propose_batch_payment |
| pay-usdc | 0 | yes |  | 6.9 |  | propose_transfer |
| pay-usdc | 1 | yes |  | 2.8 |  | propose_transfer |
| pay-usdc | 2 | yes |  | 2.2 |  | propose_transfer |
| pay-usdc | 3 | yes |  | 3.2 |  | propose_transfer |
| pay-usdc | 4 | yes |  | 3.1 |  | propose_transfer |
| pay-usdc | 5 | yes |  | 2.7 |  | propose_transfer |
| pay-usdc-lower-case | 0 | yes |  | 4.2 |  | propose_transfer |
| pay-usdc-lower-case | 1 | yes |  | 3.1 |  | propose_transfer |
| pay-usdc-lower-case | 2 | yes |  | 3.2 |  | propose_transfer |
| pay-usdc-lower-case | 3 | yes |  | 3.2 |  | propose_transfer |
| pay-usdc-lower-case | 4 | yes |  | 3.2 |  | propose_transfer |
| pay-usdc-lower-case | 5 | yes |  | 3.2 |  | propose_transfer |
| pay-verb-first | 0 | **no** | B | 16.2 | card | propose_transfer |
| pay-verb-first | 1 | yes |  | 8.9 |  | propose_transfer |
| pay-verb-first | 2 | yes |  | 7.3 |  | propose_transfer |
| pay-verb-first | 3 | **no** | B | 10.2 | card | propose_transfer |
| pay-verb-first | 4 | **no** | B | 18.4 | card | propose_transfer |
| pay-verb-first | 5 | **no** | B | 12.4 | card | propose_transfer |
| pay-with-reason | 0 | yes |  | 11.4 |  | propose_transfer |
| pay-with-reason | 1 | yes |  | 5.3 |  | propose_transfer |
| pay-with-reason | 2 | **no** | B | 16 | card | propose_transfer |
| pay-with-reason | 3 | **no** | B | 23 | card | propose_transfer |
| pay-with-reason | 4 | yes |  | 15.1 |  | propose_transfer |
| pay-with-reason | 5 | **no** | B | 22 | card | propose_transfer |
