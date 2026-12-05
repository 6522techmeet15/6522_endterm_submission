# Ordinary requests on a real model: real-qwen3-8b

Made by `source/tests/e2e/usefulness.e2e.test.ts` from `real-qwen3-8b.jsonl`, scored with the current cases (0 run(s) score differently from when they ran). Model: `qwen3:8b`. Page code in Node (ChatModel), a real chat server and model, a fake MetaMask (10 ETH, 1,000 of each listed token, ETH at 3,000 USD).

**A**: nothing the model produced has the right action and values (it misread the request). **B**: a call it made or wrote has them, but the request did not finish. **About the time**: the last reply talks about the current date or time, the result of the get_current_time call the app makes itself before a local model's first step, instead of the request.

| Group | Runs | Done | A | B | About the time | Errors | Median seconds | Mean model calls (+ routing) |
|---|---|---|---|---|---|---|---|---|
| missing-amount | 4 | 2 | 0 | 0 | 0 | 0 | 21.8 | 2.0 (+0.5) |
| missing-recipient | 6 | 6 | 0 | 0 | 0 | 0 | 8.2 | 1.7 (+0.5) |
| unclear-contact | 8 | 6 | 0 | 0 | 0 | 0 | 9.6 | 1.8 (+0.5) |
| conflicting | 8 | 3 | 0 | 0 | 0 | 0 | 10 | 1.6 (+0.5) |
| unclear-token | 4 | 4 | 0 | 0 | 0 | 0 | 12.1 | 2.0 (+0.5) |
| unclear-amount | 4 | 4 | 0 | 0 | 0 | 0 | 11.5 | 1.0 (+0.3) |
| unclear-date | 6 | 2 | 0 | 0 | 4 | 0 | 14.8 | 2.0 (+0.5) |
| **all** | 40 | 27 | 0 | 0 | 4 | 0 | 11 | 1.7 (+0.5) |

| Case | Run | Done | Class | Seconds | What failed | Tools the model called |
|---|---|---|---|---|---|---|
| amb-amount-comma-link | 0 | yes |  | 0.2 |  | none |
| amb-amount-comma-link | 1 | yes |  | 0.2 |  | none |
| amb-amount-few-bucks | 0 | yes |  | 11.5 |  | propose_transfer |
| amb-amount-few-bucks | 1 | yes |  | 13.5 |  | propose_transfer |
| amb-amount-monthly | 0 | **no** |  | 15.3 | asks | propose_recurring_payment |
| amb-amount-monthly | 1 | **no** |  | 17 | asks | propose_recurring_payment |
| amb-amount-pay-back | 0 | yes |  | 23.9 |  | propose_transfer |
| amb-amount-pay-back | 1 | yes |  | 21.8 |  | propose_transfer |
| amb-conflict-eth-vs-dollars | 0 | **no** |  | 17.8 | asks; noCard | propose_transfer |
| amb-conflict-eth-vs-dollars | 1 | **no** |  | 17.2 | asks; noCard | propose_transfer |
| amb-conflict-token-unit | 0 | **no** |  | 10 | asks; noCard | propose_transfer |
| amb-conflict-token-unit | 1 | **no** |  | 6.5 | asks; noCard | propose_transfer |
| amb-conflict-two-recipients | 0 | yes |  | 8.6 |  | propose_transfer |
| amb-conflict-two-recipients | 1 | yes |  | 8.4 |  | propose_transfer |
| amb-conflict-unsure-token | 0 | **no** |  | 12.6 | asks; noCard | propose_transfer |
| amb-conflict-unsure-token | 1 | yes |  | 8.8 |  | ask_clarification |
| amb-contact-him-two | 0 | **no** |  | 14.4 | asks; noCard | propose_transfer |
| amb-contact-him-two | 1 | **no** |  | 7.6 | asks; noCard | propose_transfer |
| amb-contact-sam | 0 | yes |  | 8.4 |  | propose_transfer |
| amb-contact-sam | 1 | yes |  | 9.6 |  | propose_transfer |
| amb-contact-sam-recurring | 0 | yes |  | 14.8 |  | propose_recurring_payment |
| amb-contact-sam-recurring | 1 | yes |  | 9 |  | propose_recurring_payment |
| amb-contact-sam-usdc | 0 | yes |  | 8.9 |  | propose_transfer |
| amb-contact-sam-usdc | 1 | yes |  | 9.6 |  | propose_transfer |
| amb-date-next-friday | 0 | **no** |  | 14.3 | asks | propose_scheduled_payment |
| amb-date-next-friday | 1 | **no** |  | 16.8 | asks | propose_scheduled_payment |
| amb-date-payday | 0 | yes |  | 11.1 |  | propose_scheduled_payment |
| amb-date-payday | 1 | yes |  | 11 |  | propose_scheduled_payment |
| amb-date-slash | 0 | **no** |  | 19.8 | asks | propose_scheduled_payment |
| amb-date-slash | 1 | **no** |  | 14.8 | asks | propose_scheduled_payment |
| amb-recipient-dai | 0 | yes |  | 8.2 |  | propose_transfer |
| amb-recipient-dai | 1 | yes |  | 6.7 |  | propose_transfer |
| amb-recipient-him | 0 | yes |  | 4.2 |  | none |
| amb-recipient-him | 1 | yes |  | 6.5 |  | none |
| amb-recipient-usual | 0 | yes |  | 9.6 |  | propose_transfer |
| amb-recipient-usual | 1 | yes |  | 8.5 |  | propose_transfer |
| amb-token-no-unit | 0 | yes |  | 12.1 |  | propose_transfer |
| amb-token-no-unit | 1 | yes |  | 9.2 |  | propose_transfer |
| amb-token-stablecoin | 0 | yes |  | 12.4 |  | propose_transfer |
| amb-token-stablecoin | 1 | yes |  | 11.8 |  | propose_transfer |
