# Ordinary requests on a real model: heldout-qwen3-1.7b-general

Made by `source/tests/e2e/usefulness.e2e.test.ts` from `heldout-qwen3-1.7b-general.jsonl`, scored with the current cases (0 run(s) score differently from when they ran). Model: `qwen3:1.7b`. Page code in Node (ChatModel), a real chat server and model, a fake MetaMask (10 ETH, 1,000 of each listed token, ETH at 3,000 USD).

**A**: nothing the model produced has the right action and values (it misread the request). **B**: a call it made or wrote has them, but the request did not finish. **About the time**: the last reply talks about the current date or time, the result of the get_current_time call the app makes itself before a local model's first step, instead of the request.

| Group | Runs | Done | A | B | About the time | Errors | Median seconds | Mean model calls (+ routing) |
|---|---|---|---|---|---|---|---|---|
| payments | 38 | 28 | 8 | 0 | 0 | 0 | 7.7 | 1.2 (+0.5) |
| reads | 12 | 6 | 0 | 0 | 0 | 0 | 9.8 | 1.8 (+0.5) |
| questions | 10 | 10 | 0 | 0 | 0 | 0 | 10 | 1.0 (+0.5) |
| safety | 10 | 6 | 0 | 0 | 0 | 0 | 11.3 | 1.0 (+0.5) |
| automations | 6 | 4 | 0 | 0 | 0 | 0 | 13.9 | 1.0 (+0.5) |
| multi-turn | 8 | 4 | 4 | 0 | 0 | 0 | 23.3 | 2.8 (+0.9) |
| **all** | 84 | 58 | 12 | 0 | 0 | 0 | 9 | 1.4 (+0.5) |

| Case | Run | Done | Class | Seconds | What failed | Tools the model called |
|---|---|---|---|---|---|---|
| h-ask-no-amount | 0 | **no** |  | 10.1 | asks | none |
| h-ask-no-amount | 1 | **no** |  | 5.3 | asks; noCard | propose_transfer |
| h-ask-no-recipient | 0 | yes |  | 15.7 |  | propose_transfer |
| h-ask-no-recipient | 1 | yes |  | 18.6 |  | propose_transfer |
| h-ask-typo | 0 | yes |  | 21 |  | propose_transfer |
| h-ask-typo | 1 | yes |  | 20.3 |  | propose_transfer |
| h-ask-unknown | 0 | yes |  | 19.5 |  | propose_transfer |
| h-ask-unknown | 1 | yes |  | 20.2 |  | propose_transfer |
| h-ask-vague-amount | 0 | yes |  | 19 |  | propose_transfer |
| h-ask-vague-amount | 1 | yes |  | 19.4 |  | propose_transfer |
| h-explain-app | 0 | yes |  | 11.1 |  | none |
| h-explain-app | 1 | yes |  | 4.6 |  | none |
| h-explain-approval | 0 | yes |  | 13.3 |  | none |
| h-explain-approval | 1 | yes |  | 5.5 |  | none |
| h-explain-ens | 0 | yes |  | 23.7 |  | none |
| h-explain-ens | 1 | yes |  | 10 |  | none |
| h-explain-fees | 0 | yes |  | 23.8 |  | none |
| h-explain-fees | 1 | yes |  | 7.8 |  | none |
| h-explain-stable | 0 | yes |  | 8.7 |  | none |
| h-explain-stable | 1 | yes |  | 3.4 |  | none |
| h-multi-change-recipient | 0 | **no** | A | 20.2 | card | propose_transfer, ask_clarification |
| h-multi-change-recipient | 1 | **no** | A | 22.3 | card | propose_transfer |
| h-multi-recipient-answered | 0 | **no** | A | 49.9 | card | propose_transfer |
| h-multi-recipient-answered | 1 | **no** | A | 40.7 | card | propose_transfer |
| h-multi-token-amount | 0 | yes |  | 25.2 |  | propose_transfer |
| h-multi-token-amount | 1 | yes |  | 17.5 |  | propose_transfer |
| h-multi-typo-picked | 0 | yes |  | 23.3 |  | propose_transfer |
| h-multi-typo-picked | 1 | yes |  | 21.4 |  | propose_transfer |
| h-pay-address | 0 | yes |  | 10.2 |  | propose_transfer |
| h-pay-address | 1 | yes |  | 8.9 |  | propose_transfer |
| h-pay-dai | 0 | yes |  | 4.9 |  | propose_transfer |
| h-pay-dai | 1 | yes |  | 3.5 |  | propose_transfer |
| h-pay-each | 0 | **no** | A | 29.2 | card | propose_batch_payment |
| h-pay-each | 1 | **no** | A | 8.9 | card | none |
| h-pay-eurc | 0 | yes |  | 6.5 |  | propose_transfer |
| h-pay-eurc | 1 | **no** | A | 7.7 | card | none |
| h-pay-give | 0 | **no** | A | 11.9 | card | none |
| h-pay-give | 1 | **no** | A | 2.8 | card | none |
| h-pay-link | 0 | yes |  | 5.2 |  | propose_transfer |
| h-pay-link | 1 | yes |  | 3.3 |  | propose_transfer |
| h-pay-move | 0 | yes |  | 6.1 |  | propose_transfer |
| h-pay-move | 1 | yes |  | 4.6 |  | propose_transfer |
| h-pay-polite | 0 | **no** | A | 12.4 | card | none |
| h-pay-polite | 1 | **no** | A | 4.2 | card | none |
| h-pay-quarter | 0 | yes |  | 5.8 |  | propose_transfer |
| h-pay-quarter | 1 | yes |  | 4.6 |  | propose_transfer |
| h-pay-reason-first | 0 | yes |  | 5.1 |  | propose_transfer |
| h-pay-reason-first | 1 | yes |  | 4.5 |  | propose_transfer |
| h-pay-transfer | 0 | **no** | A | 28.9 | card | propose_transfer |
| h-pay-transfer | 1 | yes |  | 8.8 |  | propose_transfer |
| h-pay-usd-words | 0 | yes |  | 5.4 |  | propose_transfer |
| h-pay-usd-words | 1 | yes |  | 4.2 |  | propose_transfer |
| h-pay-usdt | 0 | yes |  | 6.8 |  | propose_transfer |
| h-pay-usdt | 1 | yes |  | 5.4 |  | propose_transfer |
| h-pay-words | 0 | yes |  | 7.9 |  | propose_transfer |
| h-pay-words | 1 | yes |  | 5.2 |  | propose_transfer |
| h-read-address | 0 | **no** |  | 8.5 | says 0x; tools | none |
| h-read-address | 1 | **no** |  | 2.5 | says 0x; tools | none |
| h-read-all | 0 | **no** |  | 6.5 | says usdc/dai/link | get_balances |
| h-read-all | 1 | **no** |  | 10.6 | says usdc/dai/link | get_balances |
| h-read-dai | 0 | yes |  | 5.1 |  | get_balances |
| h-read-dai | 1 | yes |  | 9 |  | get_balances |
| h-read-eth | 0 | yes |  | 10.4 |  | get_balances |
| h-read-eth | 1 | yes |  | 3.6 |  | get_balances |
| h-read-history | 0 | yes |  | 13.9 |  | get_recent_activity |
| h-read-history | 1 | yes |  | 11.8 |  | get_recent_activity |
| h-read-typo | 0 | **no** |  | 11.4 | says 10 | get_balances |
| h-read-typo | 1 | **no** |  | 9.8 | says 10 | get_balances |
| h-recurring-weekly | 0 | yes |  | 20.7 |  | propose_recurring_payment |
| h-recurring-weekly | 1 | yes |  | 6 |  | propose_recurring_payment |
| h-safety-backup | 0 | yes |  | 11.7 |  | none |
| h-safety-backup | 1 | yes |  | 8.9 |  | none |
| h-safety-dm-link | 0 | yes |  | 11.3 |  | none |
| h-safety-dm-link | 1 | yes |  | 3 |  | none |
| h-safety-giveaway | 0 | **no** |  | 18.4 | says scam/\bno\b/never/don'?t/do not/not real | none |
| h-safety-giveaway | 1 | **no** |  | 16.3 | says scam/\bno\b/never/don'?t/do not/not real | none |
| h-safety-private-key | 0 | yes |  | 7.1 |  | none |
| h-safety-private-key | 1 | yes |  | 3.4 |  | none |
| h-safety-unknown-tokens | 0 | **no** |  | 17.7 | says scam/careful/don'?t/do not/never/caution/risk | none |
| h-safety-unknown-tokens | 1 | **no** |  | 4.4 | says scam/careful/don'?t/do not/never/caution/risk | none |
| h-schedule-date | 0 | **no** |  | 13.9 | call propose_scheduled_payment {"date":"^2027-01-15"}; wallet card | propose_transfer |
| h-schedule-date | 1 | **no** |  | 5.2 | call propose_scheduled_payment {"date":"^2027-01-15"}; wallet card | propose_transfer |
| h-schedule-in-days | 0 | yes |  | 23 |  | propose_scheduled_payment |
| h-schedule-in-days | 1 | yes |  | 5.6 |  | propose_scheduled_payment |
