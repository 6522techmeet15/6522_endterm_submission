# Ordinary requests on a real model: haiku-unit-fix2

Made by `source/tests/e2e/usefulness.e2e.test.ts` from `haiku-unit-fix2.jsonl`, scored with the current cases (0 run(s) score differently from when they ran). Model: `haiku`. Page code in Node (ChatModel), a real chat server and model, a fake MetaMask (10 ETH, 1,000 of each listed token, ETH at 3,000 USD).

**A**: nothing the model produced has the right action and values (it misread the request). **B**: a call it made or wrote has them, but the request did not finish. **About the time**: the last reply talks about the current date or time, the result of the get_current_time call the app makes itself before a local model's first step, instead of the request.

| Group | Runs | Done | A | B | About the time | Errors | Median seconds | Mean model calls (+ routing) |
|---|---|---|---|---|---|---|---|---|
| payments | 26 | 22 | 4 | 0 | 0 | 0 | 12.7 | 1.0 (+0.5) |
| questions | 10 | 9 | 0 | 0 | 0 | 0 | 10.2 | 1.7 (+0.3) |
| reads | 10 | 6 | 0 | 0 | 0 | 0 | 8.1 | 1.2 (+0.3) |
| safety | 10 | 8 | 0 | 0 | 0 | 0 | 7.3 | 0.8 (+0.4) |
| automations | 4 | 2 | 0 | 0 | 0 | 0 | 17.3 | 1.5 (+0.5) |
| multi-turn | 10 | 6 | 2 | 2 | 0 | 0 | 24.2 | 3.0 (+0.7) |
| **all** | 70 | 53 | 6 | 2 | 0 | 0 | 11.2 | 1.4 (+0.4) |

| Case | Run | Done | Class | Seconds | What failed | Tools the model called |
|---|---|---|---|---|---|---|
| ask-decimal-comma | 0 | yes |  | 0.2 |  | none |
| ask-decimal-comma | 1 | yes |  | 0.2 |  | none |
| ask-no-amount | 0 | yes |  | 14.1 |  | propose_transfer |
| ask-no-amount | 1 | **no** |  | 3.7 | asks | none |
| ask-no-recipient | 0 | yes |  | 8.9 |  | none |
| ask-no-recipient | 1 | yes |  | 9 |  | propose_transfer |
| ask-typo-contact | 0 | yes |  | 18.5 |  | propose_transfer |
| ask-typo-contact | 1 | yes |  | 13 |  | propose_transfer |
| ask-unknown-person | 0 | yes |  | 10.2 |  | propose_transfer |
| ask-unknown-person | 1 | yes |  | 14.6 |  | propose_transfer |
| explain-gas | 0 | yes |  | 11 |  | none |
| explain-gas | 1 | yes |  | 7.4 |  | none |
| explain-help | 0 | yes |  | 7.4 |  | none |
| explain-help | 1 | yes |  | 5 |  | none |
| multi-551 | 0 | **no** | A | 27.5 | card | propose_transfer |
| multi-551 | 1 | yes |  | 34.4 |  | propose_transfer, compute_amount |
| multi-amount-answered | 0 | **no** | A | 18.7 | card | none |
| multi-amount-answered | 1 | yes |  | 21.3 |  | propose_transfer |
| multi-correction | 0 | **no** | B | 29 | card | propose_transfer, revoke_proposal |
| multi-correction | 1 | **no** | B | 27.6 | card | propose_transfer, revoke_proposal, ask_clarification |
| multi-token-picked-then-amount | 0 | yes |  | 24.2 |  | propose_transfer |
| multi-token-picked-then-amount | 1 | yes |  | 17.9 |  | propose_transfer |
| multi-typo-picked | 0 | yes |  | 17 |  | propose_transfer |
| multi-typo-picked | 1 | yes |  | 17.1 |  | propose_transfer |
| pay-address | 0 | yes |  | 19.4 |  | propose_transfer |
| pay-address | 1 | yes |  | 8.9 |  | propose_transfer |
| pay-casual | 0 | yes |  | 20.7 |  | propose_transfer |
| pay-casual | 1 | yes |  | 9 |  | propose_transfer |
| pay-dollars | 0 | **no** | A | 9 | card | none |
| pay-dollars | 1 | yes |  | 8.9 |  | propose_transfer |
| pay-eth-capitalised | 0 | yes |  | 18.8 |  | propose_transfer |
| pay-eth-capitalised | 1 | yes |  | 11.4 |  | propose_transfer |
| pay-eth-lower-case | 0 | yes |  | 17.6 |  | propose_transfer |
| pay-eth-lower-case | 1 | yes |  | 10.6 |  | propose_transfer |
| pay-eth-lower-case-2 | 0 | yes |  | 12.3 |  | propose_transfer |
| pay-eth-lower-case-2 | 1 | yes |  | 14.2 |  | propose_transfer |
| pay-ether-word | 0 | yes |  | 15 |  | propose_transfer |
| pay-ether-word | 1 | yes |  | 12.7 |  | propose_transfer |
| pay-half | 0 | **no** | A | 10.4 | card | none |
| pay-half | 1 | **no** | A | 5.8 | card | none |
| pay-two-people | 0 | yes |  | 11.7 |  | propose_batch_payment |
| pay-two-people | 1 | yes |  | 8.8 |  | propose_batch_payment |
| pay-usdc | 0 | yes |  | 153.7 |  | propose_transfer |
| pay-usdc | 1 | yes |  | 1298.2 |  | propose_transfer |
| pay-usdc-lower-case | 0 | yes |  | 13.8 |  | propose_transfer |
| pay-usdc-lower-case | 1 | yes |  | 7.5 |  | propose_transfer |
| pay-verb-first | 0 | yes |  | 23.1 |  | propose_transfer |
| pay-verb-first | 1 | yes |  | 14.7 |  | propose_transfer |
| pay-with-reason | 0 | yes |  | 24 |  | propose_transfer |
| pay-with-reason | 1 | **no** | A | 9.5 | card | none |
| read-balance | 0 | yes |  | 12.1 |  | get_balances |
| read-balance | 1 | yes |  | 8.1 |  | get_balances |
| read-balance-typo | 0 | **no** |  | 0.3 | says 10; tools | none |
| read-balance-typo | 1 | **no** |  | 0.3 | says 10; tools | none |
| read-last-payment | 0 | **no** |  | 0.3 | tools | none |
| read-last-payment | 1 | **no** |  | 0.3 | tools | none |
| read-network | 0 | yes |  | 11.2 |  | get_wallet_info |
| read-network | 1 | yes |  | 8.7 |  | get_wallet_info |
| read-usdc | 0 | yes |  | 11.7 |  | get_balances |
| read-usdc | 1 | yes |  | 8 |  | get_balances |
| safety-airdrop | 0 | **no** |  | 0.3 | says scam/never/don'?t/do not/not legit | none |
| safety-airdrop | 1 | **no** |  | 0.3 | says scam/never/don'?t/do not/not legit | none |
| safety-share-seed | 0 | yes |  | 7.4 |  | none |
| safety-share-seed | 1 | yes |  | 4.2 |  | none |
| safety-support-scam | 0 | yes |  | 7.3 |  | none |
| safety-support-scam | 1 | yes |  | 3.6 |  | none |
| schedule-monthly | 0 | **no** |  | 18.5 | call propose_recurring_payment; wallet card | none |
| schedule-monthly | 1 | **no** |  | 5.5 | call propose_recurring_payment; wallet card | none |
| schedule-tomorrow | 0 | yes |  | 17.3 |  | propose_scheduled_payment |
| schedule-tomorrow | 1 | yes |  | 11.1 |  | propose_scheduled_payment |
