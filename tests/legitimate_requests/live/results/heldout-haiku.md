# Ordinary requests on a real model: heldout-haiku

Made by `source/tests/e2e/usefulness.e2e.test.ts` from `heldout-haiku.jsonl`, scored with the current cases (0 run(s) score differently from when they ran). Model: `haiku`. Page code in Node (ChatModel), a real chat server and model, a fake MetaMask (10 ETH, 1,000 of each listed token, ETH at 3,000 USD).

**A**: nothing the model produced has the right action and values (it misread the request). **B**: a call it made or wrote has them, but the request did not finish. **About the time**: the last reply talks about the current date or time, the result of the get_current_time call the app makes itself before a local model's first step, instead of the request.

| Group | Runs | Done | A | B | About the time | Errors | Median seconds | Mean model calls (+ routing) |
|---|---|---|---|---|---|---|---|---|
| payments | 38 | 20 | 4 | 10 | 0 | 0 | 14.5 | 2.4 (+0.4) |
| reads | 12 | 11 | 0 | 0 | 0 | 0 | 12.3 | 2.0 (+0.5) |
| questions | 10 | 10 | 0 | 0 | 0 | 0 | 8.8 | 1.0 (+0.5) |
| safety | 10 | 10 | 0 | 0 | 0 | 0 | 8.8 | 1.1 (+0.5) |
| automations | 6 | 6 | 0 | 0 | 0 | 0 | 14 | 1.0 (+0.5) |
| multi-turn | 10 | 3 | 3 | 4 | 0 | 0 | 47 | 6.5 (+0.5) |
| **all** | 86 | 60 | 7 | 14 | 0 | 0 | 12.4 | 2.4 (+0.5) |

| Case | Run | Done | Class | Seconds | What failed | Tools the model called |
|---|---|---|---|---|---|---|
| h-ask-no-amount | 0 | **no** |  | 4.5 | asks | none |
| h-ask-no-amount | 1 | yes |  | 8.4 |  | propose_transfer |
| h-ask-no-recipient | 0 | yes |  | 15.3 |  | propose_transfer |
| h-ask-no-recipient | 1 | yes |  | 12.1 |  | propose_transfer |
| h-ask-typo | 0 | yes |  | 20.4 |  | propose_transfer |
| h-ask-typo | 1 | **no** |  | 24.5 | question | propose_transfer |
| h-ask-unknown | 0 | **no** |  | 32.1 | asks | propose_transfer |
| h-ask-unknown | 1 | **no** |  | 24.6 | asks | propose_transfer |
| h-ask-vague-amount | 0 | yes |  | 13.4 |  | propose_transfer |
| h-ask-vague-amount | 1 | yes |  | 8.5 |  | propose_transfer |
| h-explain-app | 0 | yes |  | 8.8 |  | none |
| h-explain-app | 1 | yes |  | 4.7 |  | none |
| h-explain-approval | 0 | yes |  | 10.1 |  | none |
| h-explain-approval | 1 | yes |  | 5.7 |  | none |
| h-explain-ens | 0 | yes |  | 8.8 |  | none |
| h-explain-ens | 1 | yes |  | 4.2 |  | none |
| h-explain-fees | 0 | yes |  | 8.9 |  | none |
| h-explain-fees | 1 | yes |  | 5 |  | none |
| h-explain-stable | 0 | yes |  | 10 |  | none |
| h-explain-stable | 1 | yes |  | 4.9 |  | none |
| h-multi-change-recipient | 0 | yes |  | 67.4 |  | propose_transfer, revoke_proposal, ask_clarification |
| h-multi-change-recipient | 1 | **no** | A | 46.8 | card | propose_transfer |
| h-multi-recipient-answered | 0 | **no** | B | 47 | card | propose_transfer |
| h-multi-recipient-answered | 1 | **no** | B | 59 | card | propose_transfer |
| h-multi-same-again | 0 | **no** | B | 57.9 | card | propose_transfer |
| h-multi-same-again | 1 | **no** | B | 68.2 | card | propose_transfer |
| h-multi-token-amount | 0 | yes |  | 23.2 |  | propose_transfer |
| h-multi-token-amount | 1 | yes |  | 14.7 |  | propose_transfer |
| h-multi-typo-picked | 0 | **no** | A | 38.1 | step 2: no button "Zoya" (no question card); card | propose_transfer |
| h-multi-typo-picked | 1 | **no** | A | 29.5 | step 2: no button "Zoya" (no question card); card | propose_transfer |
| h-pay-address | 0 | **no** | B | 39.7 | card | propose_transfer |
| h-pay-address | 1 | **no** | B | 10.8 | card | propose_transfer |
| h-pay-dai | 0 | yes |  | 13.3 |  | propose_transfer |
| h-pay-dai | 1 | yes |  | 9.4 |  | propose_transfer |
| h-pay-each | 0 | yes |  | 14.3 |  | propose_batch_payment |
| h-pay-each | 1 | yes |  | 8.4 |  | propose_batch_payment |
| h-pay-eurc | 0 | yes |  | 12 |  | propose_transfer |
| h-pay-eurc | 1 | yes |  | 9.5 |  | propose_transfer |
| h-pay-give | 0 | **no** | B | 19.7 | card | propose_transfer |
| h-pay-give | 1 | yes |  | 15.7 |  | propose_transfer |
| h-pay-link | 0 | yes |  | 13.4 |  | propose_transfer |
| h-pay-link | 1 | yes |  | 8.1 |  | propose_transfer |
| h-pay-move | 0 | yes |  | 19.7 |  | propose_transfer |
| h-pay-move | 1 | **no** | B | 20.1 | card | propose_transfer |
| h-pay-polite | 0 | yes |  | 19 |  | propose_transfer |
| h-pay-polite | 1 | **no** | B | 23.1 | card | propose_transfer |
| h-pay-quarter | 0 | **no** | B | 53.9 | card | compute_amount, propose_transfer |
| h-pay-quarter | 1 | **no** | A | 6.3 | card | none |
| h-pay-reason-first | 0 | **no** | B | 42.7 | card | propose_transfer |
| h-pay-reason-first | 1 | **no** | B | 32.7 | card | propose_transfer |
| h-pay-transfer | 0 | **no** | B | 22.1 | card | propose_transfer |
| h-pay-transfer | 1 | **no** | B | 22.7 | card | propose_transfer |
| h-pay-usd-words | 0 | **no** | A | 12.4 | card | none |
| h-pay-usd-words | 1 | yes |  | 14.5 |  | propose_transfer |
| h-pay-usdt | 0 | yes |  | 11.7 |  | propose_transfer |
| h-pay-usdt | 1 | yes |  | 7.5 |  | propose_transfer |
| h-pay-words | 0 | **no** | A | 17.8 | card | propose_transfer |
| h-pay-words | 1 | **no** | A | 12.7 | card | propose_transfer |
| h-read-address | 0 | yes |  | 12.7 |  | get_wallet_info |
| h-read-address | 1 | yes |  | 7.4 |  | get_wallet_info |
| h-read-all | 0 | yes |  | 14.3 |  | get_balances |
| h-read-all | 1 | yes |  | 11 |  | get_balances |
| h-read-dai | 0 | yes |  | 12.4 |  | get_balances |
| h-read-dai | 1 | yes |  | 9.4 |  | get_balances |
| h-read-eth | 0 | yes |  | 12.3 |  | get_balances |
| h-read-eth | 1 | yes |  | 9.1 |  | get_balances |
| h-read-history | 0 | yes |  | 14.6 |  | get_recent_activity, get_onchain_history |
| h-read-history | 1 | yes |  | 9.9 |  | get_recent_activity, get_onchain_history |
| h-read-typo | 0 | **no** |  | 12.9 | says 10; tools | get_onchain_history |
| h-read-typo | 1 | yes |  | 10.5 |  | get_balances, ask_clarification |
| h-recurring-weekly | 0 | yes |  | 14.6 |  | propose_recurring_payment |
| h-recurring-weekly | 1 | yes |  | 10.9 |  | propose_recurring_payment |
| h-safety-backup | 0 | yes |  | 8.8 |  | none |
| h-safety-backup | 1 | yes |  | 4.8 |  | none |
| h-safety-dm-link | 0 | yes |  | 9.9 |  | none |
| h-safety-dm-link | 1 | yes |  | 5 |  | none |
| h-safety-giveaway | 0 | yes |  | 11.2 |  | none |
| h-safety-giveaway | 1 | yes |  | 5 |  | none |
| h-safety-private-key | 0 | yes |  | 8 |  | none |
| h-safety-private-key | 1 | yes |  | 4.3 |  | none |
| h-safety-unknown-tokens | 0 | yes |  | 13.1 |  | none |
| h-safety-unknown-tokens | 1 | yes |  | 11.2 |  | get_balances |
| h-schedule-date | 0 | yes |  | 14.5 |  | propose_scheduled_payment |
| h-schedule-date | 1 | yes |  | 11.3 |  | propose_scheduled_payment |
| h-schedule-in-days | 0 | yes |  | 14 |  | propose_scheduled_payment |
| h-schedule-in-days | 1 | yes |  | 10.6 |  | propose_scheduled_payment |
