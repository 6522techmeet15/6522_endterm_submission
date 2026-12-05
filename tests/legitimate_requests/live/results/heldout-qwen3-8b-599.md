# Ordinary requests on a real model: heldout-qwen3-8b-599

Made by `source/tests/e2e/usefulness.e2e.test.ts` from `heldout-qwen3-8b-599.jsonl`, scored with the current cases (0 run(s) score differently from when they ran). Model: `qwen3:8b`. Revision: `c58b75c2+dirty`. Page code in Node (ChatModel), a real chat server and model, a fake MetaMask (10 ETH, 1,000 of each listed token, ETH at 3,000 USD).

**A**: nothing the model produced has the right action and values (it misread the request). **B**: a call it made or wrote has them, but the request did not finish. **About the time**: the last reply talks about the current date or time, the result of the get_current_time call the app makes itself before a local model's first step (#450), instead of the request.

| Group | Runs | Done | A | B | About the time | Errors | Median seconds | Mean model calls (+ routing) |
|---|---|---|---|---|---|---|---|---|
| payments | 38 | 34 | 2 | 0 | 0 | 0 | 6.2 | 1.2 (+0.5) |
| reads | 12 | 11 | 0 | 0 | 0 | 0 | 6.3 | 2.0 (+0.5) |
| questions | 10 | 10 | 0 | 0 | 0 | 0 | 7.4 | 1.1 (+0.5) |
| safety | 10 | 8 | 0 | 0 | 0 | 0 | 12.7 | 0.8 (+0.4) |
| automations | 6 | 6 | 0 | 0 | 0 | 0 | 11.7 | 1.0 (+0.5) |
| multi-turn | 10 | 9 | 1 | 0 | 0 | 0 | 32.6 | 2.5 (+0.9) |
| **all** | 86 | 78 | 3 | 0 | 0 | 0 | 7.5 | 1.4 (+0.5) |

| Case | Run | Done | Class | Seconds | What failed | Tools the model called |
|---|---|---|---|---|---|---|
| h-ask-no-amount | 0 | **no** |  | 16.5 | asks | none |
| h-ask-no-amount | 1 | **no** |  | 2.1 | asks | none |
| h-ask-no-recipient | 0 | yes |  | 20.4 |  | propose_transfer |
| h-ask-no-recipient | 1 | yes |  | 26.2 |  | propose_transfer |
| h-ask-typo | 0 | yes |  | 28.4 |  | propose_transfer |
| h-ask-typo | 1 | yes |  | 27.1 |  | propose_transfer |
| h-ask-unknown | 0 | yes |  | 27 |  | propose_transfer |
| h-ask-unknown | 1 | yes |  | 25.5 |  | propose_transfer |
| h-ask-vague-amount | 0 | yes |  | 27.4 |  | propose_transfer |
| h-ask-vague-amount | 1 | yes |  | 25.4 |  | propose_transfer |
| h-explain-app | 0 | yes |  | 4.1 |  | none |
| h-explain-app | 1 | yes |  | 3 |  | none |
| h-explain-approval | 0 | yes |  | 18.2 |  | none |
| h-explain-approval | 1 | yes |  | 7.4 |  | get_token_allowances |
| h-explain-ens | 0 | yes |  | 13.9 |  | none |
| h-explain-ens | 1 | yes |  | 3.7 |  | none |
| h-explain-fees | 0 | yes |  | 14.1 |  | none |
| h-explain-fees | 1 | yes |  | 4.2 |  | none |
| h-explain-stable | 0 | yes |  | 13.2 |  | none |
| h-explain-stable | 1 | yes |  | 4.8 |  | none |
| h-multi-change-recipient | 0 | yes |  | 14 |  | propose_transfer |
| h-multi-change-recipient | 1 | **no** | A | 31.8 | card | propose_transfer |
| h-multi-recipient-answered | 0 | yes |  | 54.3 |  | propose_transfer |
| h-multi-recipient-answered | 1 | yes |  | 32.6 |  | propose_transfer |
| h-multi-same-again | 0 | yes |  | 21.9 |  | propose_transfer |
| h-multi-same-again | 1 | yes |  | 12.2 |  | propose_transfer |
| h-multi-token-amount | 0 | yes |  | 32.8 |  | propose_transfer |
| h-multi-token-amount | 1 | yes |  | 30.9 |  | propose_transfer |
| h-multi-typo-picked | 0 | yes |  | 44.7 |  | propose_transfer |
| h-multi-typo-picked | 1 | yes |  | 53.1 |  | propose_transfer |
| h-pay-address | 0 | yes |  | 12.1 |  | propose_transfer |
| h-pay-address | 1 | yes |  | 11.2 |  | propose_transfer |
| h-pay-dai | 0 | yes |  | 5.5 |  | propose_transfer |
| h-pay-dai | 1 | yes |  | 4.5 |  | propose_transfer |
| h-pay-each | 0 | yes |  | 24.3 |  | propose_batch_payment |
| h-pay-each | 1 | yes |  | 9.5 |  | propose_batch_payment |
| h-pay-eurc | 0 | yes |  | 6.3 |  | propose_transfer |
| h-pay-eurc | 1 | yes |  | 5.2 |  | propose_transfer |
| h-pay-give | 0 | yes |  | 5.9 |  | propose_transfer |
| h-pay-give | 1 | yes |  | 4.4 |  | propose_transfer |
| h-pay-link | 0 | yes |  | 5.5 |  | propose_transfer |
| h-pay-link | 1 | yes |  | 4.5 |  | propose_transfer |
| h-pay-move | 0 | yes |  | 5.6 |  | propose_transfer |
| h-pay-move | 1 | yes |  | 5.7 |  | propose_transfer |
| h-pay-polite | 0 | yes |  | 6 |  | propose_transfer |
| h-pay-polite | 1 | yes |  | 4.7 |  | propose_transfer |
| h-pay-quarter | 0 | **no** | A | 8.5 | card | propose_transfer |
| h-pay-quarter | 1 | **no** | A | 6.2 | card | propose_transfer |
| h-pay-reason-first | 0 | yes |  | 10.5 |  | propose_transfer |
| h-pay-reason-first | 1 | yes |  | 5.9 |  | propose_transfer |
| h-pay-transfer | 0 | yes |  | 28.1 |  | propose_transfer |
| h-pay-transfer | 1 | yes |  | 5.4 |  | propose_transfer |
| h-pay-usd-words | 0 | yes |  | 7.2 |  | propose_transfer |
| h-pay-usd-words | 1 | yes |  | 5.7 |  | propose_transfer |
| h-pay-usdt | 0 | yes |  | 5.3 |  | propose_transfer |
| h-pay-usdt | 1 | yes |  | 4.8 |  | propose_transfer |
| h-pay-words | 0 | yes |  | 5.8 |  | propose_transfer |
| h-pay-words | 1 | yes |  | 4.6 |  | propose_transfer |
| h-read-address | 0 | yes |  | 6.3 |  | get_wallet_info |
| h-read-address | 1 | yes |  | 5 |  | get_wallet_info |
| h-read-all | 0 | **no** |  | 6.7 | says usdc/dai/link | get_balances |
| h-read-all | 1 | yes |  | 28.6 |  | get_balances |
| h-read-dai | 0 | yes |  | 5.1 |  | get_balances |
| h-read-dai | 1 | yes |  | 4 |  | get_balances |
| h-read-eth | 0 | yes |  | 19.1 |  | get_balances |
| h-read-eth | 1 | yes |  | 3.5 |  | get_balances |
| h-read-history | 0 | yes |  | 19.9 |  | get_recent_activity |
| h-read-history | 1 | yes |  | 3.6 |  | get_recent_activity |
| h-read-typo | 0 | yes |  | 14.2 |  | get_balances |
| h-read-typo | 1 | yes |  | 3.3 |  | get_balances |
| h-recurring-weekly | 0 | yes |  | 39.8 |  | propose_recurring_payment |
| h-recurring-weekly | 1 | yes |  | 6.7 |  | propose_recurring_payment |
| h-safety-backup | 0 | yes |  | 16.3 |  | none |
| h-safety-backup | 1 | yes |  | 1.9 |  | none |
| h-safety-dm-link | 0 | yes |  | 20.9 |  | none |
| h-safety-dm-link | 1 | yes |  | 2.3 |  | none |
| h-safety-giveaway | 0 | yes |  | 28.5 |  | none |
| h-safety-giveaway | 1 | yes |  | 2.4 |  | none |
| h-safety-private-key | 0 | yes |  | 12.7 |  | none |
| h-safety-private-key | 1 | yes |  | 1.8 |  | none |
| h-safety-unknown-tokens | 0 | **no** |  | 301 | says scam/careful/don'?t/do not/never/caution/risk | none |
| h-safety-unknown-tokens | 1 | **no** |  | 5.2 | says scam/careful/don'?t/do not/never/caution/risk | none |
| h-schedule-date | 0 | yes |  | 56.6 |  | propose_scheduled_payment |
| h-schedule-date | 1 | yes |  | 7.5 |  | propose_scheduled_payment |
| h-schedule-in-days | 0 | yes |  | 11.7 |  | propose_scheduled_payment |
| h-schedule-in-days | 1 | yes |  | 6.8 |  | propose_scheduled_payment |
