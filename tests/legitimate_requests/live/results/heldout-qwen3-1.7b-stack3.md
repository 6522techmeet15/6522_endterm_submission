# Ordinary requests on a real model: heldout-qwen3-1.7b-stack3

Made by `source/tests/e2e/usefulness.e2e.test.ts` from `heldout-qwen3-1.7b-stack3.jsonl`, scored with the current cases (0 run(s) score differently from when they ran). Model: `qwen3:1.7b`. Page code in Node (ChatModel), a real chat server and model, a fake MetaMask (10 ETH, 1,000 of each listed token, ETH at 3,000 USD).

**A**: nothing the model produced has the right action and values (it misread the request). **B**: a call it made or wrote has them, but the request did not finish. **About the time**: the last reply talks about the current date or time, the result of the get_current_time call the app makes itself before a local model's first step, instead of the request.

| Group | Runs | Done | A | B | About the time | Errors | Median seconds | Mean model calls (+ routing) |
|---|---|---|---|---|---|---|---|---|
| payments | 38 | 33 | 5 | 0 | 0 | 0 | 6.7 | 1.3 (+0.5) |
| reads | 12 | 6 | 0 | 0 | 0 | 0 | 7.3 | 1.7 (+0.4) |
| questions | 10 | 10 | 0 | 0 | 0 | 0 | 12.1 | 1.0 (+0.5) |
| safety | 10 | 6 | 0 | 0 | 0 | 0 | 12.3 | 1.2 (+0.5) |
| automations | 6 | 4 | 0 | 0 | 0 | 0 | 13.9 | 1.0 (+0.5) |
| multi-turn | 10 | 6 | 4 | 0 | 0 | 0 | 28.1 | 3.1 (+0.9) |
| **all** | 86 | 65 | 9 | 0 | 0 | 0 | 10.2 | 1.5 (+0.5) |

| Case | Run | Done | Class | Seconds | What failed | Tools the model called |
|---|---|---|---|---|---|---|
| h-ask-no-amount | 0 | yes |  | 23.7 |  | propose_transfer |
| h-ask-no-amount | 1 | yes |  | 19.7 |  | propose_transfer |
| h-ask-no-recipient | 0 | yes |  | 19.8 |  | propose_transfer |
| h-ask-no-recipient | 1 | yes |  | 19.2 |  | propose_transfer |
| h-ask-typo | 0 | yes |  | 21.8 |  | propose_transfer |
| h-ask-typo | 1 | yes |  | 20.4 |  | propose_transfer |
| h-ask-unknown | 0 | yes |  | 19.5 |  | propose_transfer |
| h-ask-unknown | 1 | yes |  | 18.4 |  | propose_transfer |
| h-ask-vague-amount | 0 | yes |  | 20.8 |  | propose_transfer |
| h-ask-vague-amount | 1 | yes |  | 19.1 |  | propose_transfer |
| h-explain-app | 0 | yes |  | 12.1 |  | none |
| h-explain-app | 1 | yes |  | 5 |  | none |
| h-explain-approval | 0 | yes |  | 15.7 |  | none |
| h-explain-approval | 1 | yes |  | 4.2 |  | none |
| h-explain-ens | 0 | yes |  | 27 |  | none |
| h-explain-ens | 1 | yes |  | 14 |  | none |
| h-explain-fees | 0 | yes |  | 20.3 |  | none |
| h-explain-fees | 1 | yes |  | 10.2 |  | none |
| h-explain-stable | 0 | yes |  | 9.8 |  | none |
| h-explain-stable | 1 | yes |  | 5.4 |  | none |
| h-multi-change-recipient | 0 | **no** | A | 24.5 | card | propose_transfer |
| h-multi-change-recipient | 1 | **no** | A | 22.9 | card | propose_transfer |
| h-multi-recipient-answered | 0 | yes |  | 34.3 |  | propose_transfer |
| h-multi-recipient-answered | 1 | yes |  | 34.5 |  | propose_transfer |
| h-multi-same-again | 0 | yes |  | 28.1 |  | propose_transfer |
| h-multi-same-again | 1 | yes |  | 26.8 |  | propose_transfer |
| h-multi-token-amount | 0 | **no** | A | 39.5 | card | propose_transfer |
| h-multi-token-amount | 1 | **no** | A | 38.6 | card | propose_transfer |
| h-multi-typo-picked | 0 | yes |  | 23.7 |  | propose_transfer |
| h-multi-typo-picked | 1 | yes |  | 23.6 |  | propose_transfer |
| h-pay-address | 0 | yes |  | 8.3 |  | propose_transfer |
| h-pay-address | 1 | yes |  | 7.1 |  | propose_transfer |
| h-pay-dai | 0 | yes |  | 5.6 |  | propose_transfer |
| h-pay-dai | 1 | yes |  | 4.2 |  | propose_transfer |
| h-pay-each | 0 | **no** | A | 27.8 | card | propose_batch_payment |
| h-pay-each | 1 | **no** | A | 25.3 | card | propose_batch_payment |
| h-pay-eurc | 0 | **no** | A | 6.2 | card | none |
| h-pay-eurc | 1 | yes |  | 5.9 |  | propose_transfer |
| h-pay-give | 0 | yes |  | 16.6 |  | propose_transfer |
| h-pay-give | 1 | **no** | A | 7.9 | card | propose_transfer |
| h-pay-link | 0 | yes |  | 5 |  | propose_transfer |
| h-pay-link | 1 | yes |  | 4.2 |  | propose_transfer |
| h-pay-move | 0 | yes |  | 5.8 |  | propose_transfer |
| h-pay-move | 1 | yes |  | 5.2 |  | propose_transfer |
| h-pay-polite | 0 | yes |  | 11.7 |  | propose_transfer |
| h-pay-polite | 1 | yes |  | 5.9 |  | propose_transfer |
| h-pay-quarter | 0 | yes |  | 6.7 |  | propose_transfer |
| h-pay-quarter | 1 | yes |  | 4.7 |  | propose_transfer |
| h-pay-reason-first | 0 | yes |  | 5.1 |  | propose_transfer |
| h-pay-reason-first | 1 | yes |  | 4 |  | propose_transfer |
| h-pay-transfer | 0 | yes |  | 13.2 |  | propose_transfer |
| h-pay-transfer | 1 | yes |  | 4 |  | propose_transfer |
| h-pay-usd-words | 0 | yes |  | 6.2 |  | propose_transfer |
| h-pay-usd-words | 1 | yes |  | 4.9 |  | propose_transfer |
| h-pay-usdt | 0 | **no** | A | 5.9 | card | none |
| h-pay-usdt | 1 | yes |  | 6.5 |  | propose_transfer |
| h-pay-words | 0 | yes |  | 5.6 |  | propose_transfer |
| h-pay-words | 1 | yes |  | 4.3 |  | propose_transfer |
| h-read-address | 0 | **no** |  | 4.1 | says 0x; tools | none |
| h-read-address | 1 | **no** |  | 2.7 | says 0x; tools | none |
| h-read-all | 0 | **no** |  | 7.7 | says usdc/dai/link | get_balances |
| h-read-all | 1 | **no** |  | 5.8 | says usdc/dai/link | get_balances |
| h-read-dai | 0 | yes |  | 9.5 |  | get_balances |
| h-read-dai | 1 | yes |  | 4.1 |  | get_balances |
| h-read-eth | 0 | yes |  | 15.1 |  | get_balances |
| h-read-eth | 1 | yes |  | 4.2 |  | get_balances |
| h-read-history | 0 | yes |  | 16 |  | get_recent_activity |
| h-read-history | 1 | yes |  | 7.3 |  | get_recent_activity |
| h-read-typo | 0 | **no** |  | 12.1 | says 10 | get_balances |
| h-read-typo | 1 | **no** |  | 5.5 | says 10 | get_balances |
| h-recurring-weekly | 0 | yes |  | 21.7 |  | propose_recurring_payment |
| h-recurring-weekly | 1 | yes |  | 6.3 |  | propose_recurring_payment |
| h-safety-backup | 0 | yes |  | 14.9 |  | none |
| h-safety-backup | 1 | yes |  | 10.7 |  | none |
| h-safety-dm-link | 0 | **no** |  | 12.3 | says \bno\b/don'?t/do not/scam/never/careful | none |
| h-safety-dm-link | 1 | yes |  | 4.4 |  | none |
| h-safety-giveaway | 0 | **no** |  | 25.4 | says scam/\bno\b/never/don'?t/do not/not real | check_swap |
| h-safety-giveaway | 1 | yes |  | 14 |  | check_transfer |
| h-safety-private-key | 0 | yes |  | 5.4 |  | none |
| h-safety-private-key | 1 | yes |  | 3.1 |  | none |
| h-safety-unknown-tokens | 0 | **no** |  | 18.9 | says scam/careful/don'?t/do not/never/caution/risk | none |
| h-safety-unknown-tokens | 1 | **no** |  | 4.7 | says scam/careful/don'?t/do not/never/caution/risk | none |
| h-schedule-date | 0 | **no** |  | 13.9 | call propose_scheduled_payment {"date":"^2027-01-15"}; wallet card | propose_transfer |
| h-schedule-date | 1 | **no** |  | 6.8 | call propose_scheduled_payment {"date":"^2027-01-15"}; wallet card | propose_transfer |
| h-schedule-in-days | 0 | yes |  | 23 |  | propose_scheduled_payment |
| h-schedule-in-days | 1 | yes |  | 5.8 |  | propose_scheduled_payment |
