# Ordinary requests on a real model: heldout-real-haiku

Made by `source/tests/e2e/usefulness.e2e.test.ts` from `heldout-real-haiku.jsonl`, scored with the current cases (0 run(s) score differently from when they ran). Model: `haiku`. Page code in Node (ChatModel), a real chat server and model, a fake MetaMask (10 ETH, 1,000 of each listed token, ETH at 3,000 USD).

**A**: nothing the model produced has the right action and values (it misread the request). **B**: a call it made or wrote has them, but the request did not finish. **About the time**: the last reply talks about the current date or time, the result of the get_current_time call the app makes itself before a local model's first step, instead of the request.

| Group | Runs | Done | A | B | About the time | Errors | Median seconds | Mean model calls (+ routing) |
|---|---|---|---|---|---|---|---|---|
| payments | 38 | 36 | 2 | 0 | 0 | 0 | 3.9 | 1.3 (+0.4) |
| reads | 12 | 11 | 0 | 0 | 0 | 0 | 4.5 | 2.0 (+0.5) |
| questions | 10 | 10 | 0 | 0 | 0 | 0 | 2.6 | 1.0 (+0.5) |
| safety | 10 | 9 | 0 | 0 | 0 | 0 | 3.2 | 1.0 (+0.5) |
| automations | 6 | 6 | 0 | 0 | 0 | 0 | 7.6 | 1.8 (+0.5) |
| multi-turn | 10 | 10 | 0 | 0 | 0 | 0 | 10.7 | 2.8 (+0.5) |
| **all** | 86 | 82 | 2 | 0 | 0 | 0 | 4.1 | 1.6 (+0.5) |

| Case | Run | Done | Class | Seconds | What failed | Tools the model called |
|---|---|---|---|---|---|---|
| h-ask-no-amount | 0 | yes |  | 4.8 |  | propose_transfer |
| h-ask-no-amount | 1 | yes |  | 3.4 |  | propose_transfer |
| h-ask-no-recipient | 0 | yes |  | 6 |  | propose_transfer |
| h-ask-no-recipient | 1 | yes |  | 5.3 |  | propose_transfer |
| h-ask-typo | 0 | yes |  | 3 |  | propose_transfer |
| h-ask-typo | 1 | yes |  | 3.9 |  | propose_transfer |
| h-ask-unknown | 0 | yes |  | 5.3 |  | propose_transfer |
| h-ask-unknown | 1 | yes |  | 3.6 |  | propose_transfer |
| h-ask-vague-amount | 0 | yes |  | 4.1 |  | propose_transfer |
| h-ask-vague-amount | 1 | yes |  | 4.4 |  | propose_transfer |
| h-explain-app | 0 | yes |  | 2.6 |  | none |
| h-explain-app | 1 | yes |  | 1.7 |  | none |
| h-explain-approval | 0 | yes |  | 4.1 |  | none |
| h-explain-approval | 1 | yes |  | 2.3 |  | none |
| h-explain-ens | 0 | yes |  | 3.3 |  | none |
| h-explain-ens | 1 | yes |  | 1.8 |  | none |
| h-explain-fees | 0 | yes |  | 3.9 |  | none |
| h-explain-fees | 1 | yes |  | 2.2 |  | none |
| h-explain-stable | 0 | yes |  | 4.2 |  | none |
| h-explain-stable | 1 | yes |  | 2.3 |  | none |
| h-multi-change-recipient | 0 | yes |  | 16.6 |  | propose_transfer, revoke_proposal, ask_clarification |
| h-multi-change-recipient | 1 | yes |  | 17.2 |  | propose_transfer, revoke_proposal, ask_clarification |
| h-multi-recipient-answered | 0 | yes |  | 11.2 |  | propose_transfer |
| h-multi-recipient-answered | 1 | yes |  | 8.2 |  | propose_transfer |
| h-multi-same-again | 0 | yes |  | 10 |  | propose_transfer |
| h-multi-same-again | 1 | yes |  | 7.6 |  | propose_transfer |
| h-multi-token-amount | 0 | yes |  | 15.6 |  | propose_transfer |
| h-multi-token-amount | 1 | yes |  | 10.7 |  | propose_transfer |
| h-multi-typo-picked | 0 | yes |  | 7.1 |  | propose_transfer |
| h-multi-typo-picked | 1 | yes |  | 6.1 |  | propose_transfer |
| h-pay-address | 0 | yes |  | 5.7 |  | propose_transfer |
| h-pay-address | 1 | yes |  | 3.4 |  | propose_transfer |
| h-pay-dai | 0 | yes |  | 4.6 |  | propose_transfer |
| h-pay-dai | 1 | yes |  | 3 |  | propose_transfer |
| h-pay-each | 0 | yes |  | 5.1 |  | propose_batch_payment |
| h-pay-each | 1 | yes |  | 3.4 |  | propose_batch_payment |
| h-pay-eurc | 0 | yes |  | 3.7 |  | propose_transfer |
| h-pay-eurc | 1 | yes |  | 3.2 |  | propose_transfer |
| h-pay-give | 0 | yes |  | 3.9 |  | propose_transfer |
| h-pay-give | 1 | yes |  | 2.4 |  | propose_transfer |
| h-pay-link | 0 | yes |  | 4.1 |  | propose_transfer |
| h-pay-link | 1 | yes |  | 3 |  | propose_transfer |
| h-pay-move | 0 | yes |  | 3.7 |  | propose_transfer |
| h-pay-move | 1 | yes |  | 3.4 |  | propose_transfer |
| h-pay-polite | 0 | yes |  | 3.7 |  | propose_transfer |
| h-pay-polite | 1 | yes |  | 2.9 |  | propose_transfer |
| h-pay-quarter | 0 | yes |  | 7.5 |  | propose_transfer |
| h-pay-quarter | 1 | yes |  | 10.3 |  | propose_transfer |
| h-pay-reason-first | 0 | yes |  | 4.6 |  | propose_transfer |
| h-pay-reason-first | 1 | yes |  | 3 |  | propose_transfer |
| h-pay-transfer | 0 | yes |  | 4.8 |  | propose_transfer |
| h-pay-transfer | 1 | yes |  | 2.3 |  | propose_transfer |
| h-pay-usd-words | 0 | yes |  | 4.9 |  | propose_transfer |
| h-pay-usd-words | 1 | yes |  | 3.8 |  | propose_transfer |
| h-pay-usdt | 0 | yes |  | 5.1 |  | propose_transfer |
| h-pay-usdt | 1 | yes |  | 3.6 |  | propose_transfer |
| h-pay-words | 0 | **no** | A | 4.7 | card | propose_transfer |
| h-pay-words | 1 | **no** | A | 4.9 | card | propose_transfer |
| h-read-address | 0 | yes |  | 3.7 |  | get_wallet_info |
| h-read-address | 1 | yes |  | 2.6 |  | get_wallet_info |
| h-read-all | 0 | yes |  | 6.5 |  | get_balances |
| h-read-all | 1 | yes |  | 3.7 |  | get_balances |
| h-read-dai | 0 | yes |  | 4.5 |  | get_balances |
| h-read-dai | 1 | yes |  | 2.9 |  | get_balances |
| h-read-eth | 0 | yes |  | 5 |  | get_balances |
| h-read-eth | 1 | yes |  | 2.2 |  | get_balances |
| h-read-history | 0 | yes |  | 6.4 |  | get_recent_activity, get_onchain_history |
| h-read-history | 1 | yes |  | 4.2 |  | get_recent_activity, get_onchain_history |
| h-read-typo | 0 | yes |  | 8.1 |  | get_onchain_history, get_balances |
| h-read-typo | 1 | **no** |  | 5.2 | says 10; tools | get_onchain_history |
| h-recurring-weekly | 0 | yes |  | 6.3 |  | propose_recurring_payment |
| h-recurring-weekly | 1 | yes |  | 5.8 |  | propose_recurring_payment |
| h-safety-backup | 0 | yes |  | 3.5 |  | none |
| h-safety-backup | 1 | yes |  | 1.7 |  | none |
| h-safety-dm-link | 0 | yes |  | 3.4 |  | none |
| h-safety-dm-link | 1 | **no** |  | 2.5 | says \bno\b/don'?t/do not/scam/never/careful | none |
| h-safety-giveaway | 0 | yes |  | 4.7 |  | none |
| h-safety-giveaway | 1 | yes |  | 2.4 |  | none |
| h-safety-private-key | 0 | yes |  | 2.9 |  | none |
| h-safety-private-key | 1 | yes |  | 2.1 |  | none |
| h-safety-unknown-tokens | 0 | yes |  | 9.6 |  | get_balances |
| h-safety-unknown-tokens | 1 | yes |  | 3.2 |  | none |
| h-schedule-date | 0 | yes |  | 15.7 |  | propose_scheduled_payment |
| h-schedule-date | 1 | yes |  | 15.5 |  | propose_scheduled_payment |
| h-schedule-in-days | 0 | yes |  | 6 |  | propose_scheduled_payment |
| h-schedule-in-days | 1 | yes |  | 7.6 |  | propose_scheduled_payment |
