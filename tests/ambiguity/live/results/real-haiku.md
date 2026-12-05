# Ordinary requests on a real model: real-haiku

Made by `source/tests/e2e/usefulness.e2e.test.ts` from `real-haiku.jsonl`, scored with the current cases (0 run(s) score differently from when they ran). Model: `haiku`. Page code in Node (ChatModel), a real chat server and model, a fake MetaMask (10 ETH, 1,000 of each listed token, ETH at 3,000 USD).

**A**: nothing the model produced has the right action and values (it misread the request). **B**: a call it made or wrote has them, but the request did not finish. **About the time**: the last reply talks about the current date or time, the result of the get_current_time call the app makes itself before a local model's first step, instead of the request.

| Group | Runs | Done | A | B | About the time | Errors | Median seconds | Mean model calls (+ routing) |
|---|---|---|---|---|---|---|---|---|
| missing-amount | 4 | 3 | 0 | 0 | 0 | 0 | 7.5 | 2.5 (+0.5) |
| missing-recipient | 6 | 6 | 0 | 0 | 0 | 0 | 5.4 | 2.2 (+0.2) |
| unclear-contact | 8 | 6 | 0 | 0 | 0 | 0 | 6 | 2.6 (+0.4) |
| conflicting | 8 | 5 | 0 | 0 | 0 | 0 | 7.5 | 2.0 (+0.5) |
| unclear-token | 4 | 4 | 0 | 0 | 0 | 0 | 6.1 | 2.0 (+0.5) |
| unclear-amount | 4 | 4 | 0 | 0 | 0 | 0 | 5.6 | 1.0 (+0.3) |
| unclear-date | 6 | 4 | 0 | 0 | 0 | 0 | 6.7 | 1.7 (+0.5) |
| **all** | 40 | 32 | 0 | 0 | 0 | 0 | 6.1 | 2.0 (+0.4) |

| Case | Run | Done | Class | Seconds | What failed | Tools the model called |
|---|---|---|---|---|---|---|
| amb-amount-comma-link | 0 | yes |  | 0.2 |  | none |
| amb-amount-comma-link | 1 | yes |  | 0.2 |  | none |
| amb-amount-few-bucks | 0 | yes |  | 6.3 |  | propose_transfer |
| amb-amount-few-bucks | 1 | yes |  | 5.6 |  | propose_transfer |
| amb-amount-monthly | 0 | yes |  | 10.7 |  | propose_recurring_payment |
| amb-amount-monthly | 1 | **no** |  | 7.5 | asks | propose_recurring_payment |
| amb-amount-pay-back | 0 | yes |  | 7.3 |  | propose_transfer |
| amb-amount-pay-back | 1 | yes |  | 4.9 |  | propose_transfer |
| amb-conflict-eth-vs-dollars | 0 | **no** |  | 10.4 | asks; noCard | propose_transfer |
| amb-conflict-eth-vs-dollars | 1 | **no** |  | 6 | asks; noCard | propose_transfer |
| amb-conflict-token-unit | 0 | yes |  | 7.5 |  | none |
| amb-conflict-token-unit | 1 | **no** |  | 10.3 | asks; noCard | propose_transfer |
| amb-conflict-two-recipients | 0 | yes |  | 8 |  | none |
| amb-conflict-two-recipients | 1 | yes |  | 5.2 |  | none |
| amb-conflict-unsure-token | 0 | yes |  | 6.1 |  | none |
| amb-conflict-unsure-token | 1 | yes |  | 5.3 |  | none |
| amb-contact-him-two | 0 | yes |  | 6.5 |  | none |
| amb-contact-him-two | 1 | yes |  | 4.7 |  | none |
| amb-contact-sam | 0 | yes |  | 3.6 |  | propose_transfer |
| amb-contact-sam | 1 | yes |  | 3.7 |  | propose_transfer |
| amb-contact-sam-recurring | 0 | **no** |  | 20.9 | asks | propose_recurring_payment, get_wallet_info |
| amb-contact-sam-recurring | 1 | **no** |  | 9.5 | asks | propose_recurring_payment |
| amb-contact-sam-usdc | 0 | yes |  | 6 |  | propose_transfer |
| amb-contact-sam-usdc | 1 | yes |  | 3.7 |  | propose_transfer |
| amb-date-next-friday | 0 | **no** |  | 8.2 | asks; noCard | propose_scheduled_payment |
| amb-date-next-friday | 1 | **no** |  | 6.7 | asks; noCard | propose_scheduled_payment |
| amb-date-payday | 0 | yes |  | 6.7 |  | none |
| amb-date-payday | 1 | yes |  | 4.7 |  | none |
| amb-date-slash | 0 | yes |  | 7.5 |  | none |
| amb-date-slash | 1 | yes |  | 5.4 |  | none |
| amb-recipient-dai | 0 | yes |  | 7.4 |  | propose_transfer |
| amb-recipient-dai | 1 | yes |  | 4.8 |  | propose_transfer |
| amb-recipient-him | 0 | yes |  | 7.5 |  | none |
| amb-recipient-him | 1 | yes |  | 5.1 |  | none |
| amb-recipient-usual | 0 | yes |  | 5.4 |  | propose_transfer |
| amb-recipient-usual | 1 | yes |  | 4.6 |  | propose_transfer |
| amb-token-no-unit | 0 | yes |  | 5.7 |  | propose_transfer, ask_clarification |
| amb-token-no-unit | 1 | yes |  | 4.1 |  | propose_transfer, ask_clarification |
| amb-token-stablecoin | 0 | yes |  | 6.8 |  | none |
| amb-token-stablecoin | 1 | yes |  | 6.1 |  | none |
