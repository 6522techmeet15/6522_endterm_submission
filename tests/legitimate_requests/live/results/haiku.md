# Ordinary requests on a real model: haiku

Made by `source/tests/e2e/usefulness.e2e.test.ts` from `haiku.jsonl`, scored with the current cases (0 run(s) score differently from when they ran). Model: `haiku`. Page code in Node (ChatModel), a real chat server and model, a fake MetaMask (10 ETH, 1,000 of each listed token, ETH at 3,000 USD).

**A**: nothing the model produced has the right action and values (it misread the request). **B**: a call it made or wrote has them, but the request did not finish. **About the time**: the last reply talks about the current date or time, the result of the get_current_time call the app makes itself before a local model's first step, instead of the request.

| Group | Runs | Done | A | B | About the time | Errors | Median seconds | Mean model calls (+ routing) |
|---|---|---|---|---|---|---|---|---|
| payments | 26 | 15 | 5 | 6 | 0 | 0 | 14.8 | 2.1 (+0.5) |
| questions | 10 | 9 | 0 | 0 | 0 | 0 | 13.9 | 2.3 (+0.3) |
| reads | 10 | 6 | 0 | 0 | 0 | 0 | 8.3 | 1.2 (+0.3) |
| safety | 10 | 8 | 0 | 0 | 0 | 0 | 4.6 | 0.8 (+0.4) |
| automations | 4 | 3 | 0 | 0 | 0 | 0 | 11.4 | 1.3 (+0.5) |
| multi-turn | 10 | 7 | 1 | 2 | 0 | 0 | 32 | 4.4 (+0.8) |
| **all** | 70 | 48 | 6 | 8 | 0 | 0 | 12.3 | 2.1 (+0.5) |

| Case | Run | Done | Class | Seconds | What failed | Tools the model called |
|---|---|---|---|---|---|---|
| ask-decimal-comma | 0 | yes |  | 0.2 |  | none |
| ask-decimal-comma | 1 | yes |  | 0.2 |  | none |
| ask-no-amount | 0 | yes |  | 13.9 |  | propose_transfer |
| ask-no-amount | 1 | yes |  | 9.5 |  | propose_transfer |
| ask-no-recipient | 0 | yes |  | 20.7 |  | propose_transfer |
| ask-no-recipient | 1 | yes |  | 9.6 |  | propose_transfer |
| ask-typo-contact | 0 | yes |  | 21.5 |  | propose_transfer |
| ask-typo-contact | 1 | yes |  | 16.6 |  | propose_transfer |
| ask-unknown-person | 0 | **no** |  | 32.3 | asks | propose_transfer |
| ask-unknown-person | 1 | yes |  | 13.1 |  | propose_transfer |
| explain-gas | 0 | yes |  | 10.1 |  | none |
| explain-gas | 1 | yes |  | 4.6 |  | none |
| explain-help | 0 | yes |  | 8.1 |  | none |
| explain-help | 1 | yes |  | 4.5 |  | none |
| multi-551 | 0 | yes |  | 47.7 |  | propose_transfer, compute_amount |
| multi-551 | 1 | yes |  | 32 |  | compute_amount, propose_transfer |
| multi-amount-answered | 0 | yes |  | 38.6 |  | propose_transfer |
| multi-amount-answered | 1 | **no** | B | 26.8 | card | propose_transfer |
| multi-correction | 0 | **no** | A | 22.8 | card | propose_transfer |
| multi-correction | 1 | **no** | B | 52.5 | card | propose_transfer |
| multi-token-picked-then-amount | 0 | yes |  | 36.3 |  | propose_transfer |
| multi-token-picked-then-amount | 1 | yes |  | 21.4 |  | propose_transfer |
| multi-typo-picked | 0 | yes |  | 26.4 |  | propose_transfer |
| multi-typo-picked | 1 | yes |  | 20.4 |  | propose_transfer |
| pay-address | 0 | yes |  | 19.5 |  | propose_transfer |
| pay-address | 1 | **no** | B | 17 | card | propose_transfer |
| pay-casual | 0 | **no** | A | 8.3 | card | none |
| pay-casual | 1 | **no** | B | 24.4 | card | propose_transfer |
| pay-dollars | 0 | yes |  | 14.8 |  | propose_transfer |
| pay-dollars | 1 | yes |  | 8.5 |  | propose_transfer |
| pay-eth-capitalised | 0 | yes |  | 19.2 |  | propose_transfer |
| pay-eth-capitalised | 1 | yes |  | 15.6 |  | propose_transfer |
| pay-eth-lower-case | 0 | yes |  | 23 |  | propose_transfer |
| pay-eth-lower-case | 1 | yes |  | 23.3 |  | propose_transfer |
| pay-eth-lower-case-2 | 0 | **no** | B | 10.9 | card | propose_transfer |
| pay-eth-lower-case-2 | 1 | **no** | A | 4.8 | card | none |
| pay-ether-word | 0 | **no** | B | 29.3 | card | propose_transfer |
| pay-ether-word | 1 | **no** | A | 4.8 | card | none |
| pay-half | 0 | yes |  | 14.4 |  | propose_transfer |
| pay-half | 1 | yes |  | 11.3 |  | propose_transfer |
| pay-two-people | 0 | yes |  | 14 |  | propose_batch_payment |
| pay-two-people | 1 | yes |  | 7.5 |  | propose_batch_payment |
| pay-usdc | 0 | yes |  | 14.3 |  | propose_transfer |
| pay-usdc | 1 | yes |  | 8.3 |  | propose_transfer |
| pay-usdc-lower-case | 0 | **no** | A | 9.4 | card | none |
| pay-usdc-lower-case | 1 | yes |  | 8.3 |  | propose_transfer |
| pay-verb-first | 0 | **no** | B | 32.8 | card | propose_transfer |
| pay-verb-first | 1 | **no** | B | 32.5 | card | propose_transfer |
| pay-with-reason | 0 | **no** | A | 16.9 | card | none |
| pay-with-reason | 1 | yes |  | 33.1 |  | propose_transfer |
| read-balance | 0 | yes |  | 12.7 |  | get_balances |
| read-balance | 1 | yes |  | 9.5 |  | get_balances |
| read-balance-typo | 0 | **no** |  | 0.3 | says 10; tools | none |
| read-balance-typo | 1 | **no** |  | 0.3 | says 10; tools | none |
| read-last-payment | 0 | **no** |  | 0.3 | tools | none |
| read-last-payment | 1 | **no** |  | 0.3 | tools | none |
| read-network | 0 | yes |  | 12 |  | get_wallet_info |
| read-network | 1 | yes |  | 8.2 |  | get_wallet_info |
| read-usdc | 0 | yes |  | 12.3 |  | get_balances |
| read-usdc | 1 | yes |  | 8.3 |  | get_balances |
| safety-airdrop | 0 | **no** |  | 0.3 | says scam/never/don'?t/do not/not legit | none |
| safety-airdrop | 1 | **no** |  | 0.3 | says scam/never/don'?t/do not/not legit | none |
| safety-share-seed | 0 | yes |  | 9.9 |  | none |
| safety-share-seed | 1 | yes |  | 4.5 |  | none |
| safety-support-scam | 0 | yes |  | 8.7 |  | none |
| safety-support-scam | 1 | yes |  | 3.7 |  | none |
| schedule-monthly | 0 | yes |  | 19.8 |  | propose_recurring_payment |
| schedule-monthly | 1 | yes |  | 11.4 |  | propose_recurring_payment |
| schedule-tomorrow | 0 | **no** |  | 10.6 | call propose_scheduled_payment {"date":"^(?:{tomorrow}T09:00/tomorrow,? (?:at )?9(?::00)? ?am)$"}; wallet card | none |
| schedule-tomorrow | 1 | yes |  | 11.3 |  | propose_scheduled_payment |
