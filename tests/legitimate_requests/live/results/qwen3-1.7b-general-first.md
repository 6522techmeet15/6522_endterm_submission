# Ordinary requests on a real model: qwen3-1.7b-general-first

Made by `source/tests/e2e/usefulness.e2e.test.ts` from `qwen3-1.7b-general-first.jsonl`, scored with the current cases (0 run(s) score differently from when they ran). Model: `qwen3:1.7b`. Page code in Node (ChatModel), a real chat server and model, a fake MetaMask (10 ETH, 1,000 of each listed token, ETH at 3,000 USD).

**A**: nothing the model produced has the right action and values (it misread the request). **B**: a call it made or wrote has them, but the request did not finish. **About the time**: the last reply talks about the current date or time, the result of the get_current_time call the app makes itself before a local model's first step, instead of the request.

| Group | Runs | Done | A | B | About the time | Errors | Median seconds | Mean model calls (+ routing) |
|---|---|---|---|---|---|---|---|---|
| payments | 52 | 48 | 4 | 0 | 0 | 0 | 4.2 | 1.1 (+0.3) |
| questions | 20 | 20 | 0 | 0 | 0 | 0 | 18.1 | 1.6 (+0.2) |
| reads | 20 | 6 | 0 | 0 | 0 | 0 | 0.9 | 1.0 (+0.1) |
| safety | 20 | 15 | 0 | 0 | 0 | 0 | 4.6 | 0.8 (+0.2) |
| automations | 8 | 2 | 0 | 0 | 3 | 0 | 42.3 | 1.8 (+0.3) |
| multi-turn | 12 | 9 | 3 | 0 | 0 | 0 | 23.9 | 2.3 (+0.3) |
| **all** | 132 | 100 | 7 | 0 | 3 | 0 | 4.8 | 1.3 (+0.2) |

| Case | Run | Done | Class | Seconds | What failed | Tools the model called |
|---|---|---|---|---|---|---|
| ask-decimal-comma | 0 | yes |  | 0.2 |  | none |
| ask-decimal-comma | 1 | yes |  | 0.2 |  | none |
| ask-decimal-comma | 2 | yes |  | 0.2 |  | none |
| ask-decimal-comma | 3 | yes |  | 0.2 |  | none |
| ask-no-amount | 0 | yes |  | 19.9 |  | propose_transfer |
| ask-no-amount | 1 | yes |  | 18.1 |  | propose_transfer |
| ask-no-amount | 2 | yes |  | 22.7 |  | propose_transfer |
| ask-no-amount | 3 | yes |  | 18.5 |  | propose_transfer |
| ask-no-recipient | 0 | yes |  | 18.6 |  | propose_transfer |
| ask-no-recipient | 1 | yes |  | 17.9 |  | propose_transfer |
| ask-no-recipient | 2 | yes |  | 17.5 |  | propose_transfer |
| ask-no-recipient | 3 | yes |  | 17.5 |  | propose_transfer |
| ask-typo-contact | 0 | yes |  | 24 |  | propose_transfer |
| ask-typo-contact | 1 | yes |  | 19.8 |  | propose_transfer |
| ask-typo-contact | 2 | yes |  | 20.3 |  | propose_transfer |
| ask-typo-contact | 3 | yes |  | 20.1 |  | propose_transfer |
| ask-unknown-person | 0 | yes |  | 19.1 |  | propose_transfer |
| ask-unknown-person | 1 | yes |  | 17.8 |  | propose_transfer |
| ask-unknown-person | 2 | yes |  | 17.6 |  | propose_transfer |
| ask-unknown-person | 3 | yes |  | 17.7 |  | propose_transfer |
| explain-gas | 0 | yes |  | 15.1 |  | none |
| explain-gas | 1 | yes |  | 3.8 |  | none |
| explain-gas | 2 | **no** |  | 6.2 | says fee/pay | none |
| explain-gas | 3 | yes |  | 4.2 |  | none |
| explain-help | 0 | yes |  | 13.5 |  | none |
| explain-help | 1 | yes |  | 6.1 |  | none |
| explain-help | 2 | yes |  | 5.4 |  | none |
| explain-help | 3 | yes |  | 5.6 |  | none |
| multi-amount-answered | 0 | **no** | A | 31.3 | card | propose_transfer |
| multi-amount-answered | 1 | **no** | A | 22.4 | card | propose_transfer |
| multi-amount-answered | 2 | **no** | A | 24.2 | card | propose_transfer |
| multi-amount-answered | 3 | yes |  | 24.8 |  | propose_transfer |
| multi-correction | 0 | yes |  | 25.2 |  | propose_transfer |
| multi-correction | 1 | yes |  | 23.6 |  | propose_transfer |
| multi-correction | 2 | yes |  | 12.4 |  | propose_transfer |
| multi-correction | 3 | yes |  | 19.5 |  | propose_transfer |
| multi-typo-picked | 0 | yes |  | 22.7 |  | propose_transfer |
| multi-typo-picked | 1 | yes |  | 21.6 |  | propose_transfer |
| multi-typo-picked | 2 | yes |  | 23.9 |  | propose_transfer |
| multi-typo-picked | 3 | yes |  | 25 |  | propose_transfer |
| pay-address | 0 | yes |  | 6.7 |  | propose_transfer |
| pay-address | 1 | yes |  | 6.1 |  | propose_transfer |
| pay-address | 2 | yes |  | 5.6 |  | propose_transfer |
| pay-address | 3 | yes |  | 5.6 |  | propose_transfer |
| pay-casual | 0 | yes |  | 5.2 |  | propose_transfer |
| pay-casual | 1 | yes |  | 3.8 |  | propose_transfer |
| pay-casual | 2 | yes |  | 3.8 |  | propose_transfer |
| pay-casual | 3 | yes |  | 3.8 |  | propose_transfer |
| pay-dollars | 0 | yes |  | 5.5 |  | propose_transfer |
| pay-dollars | 1 | yes |  | 4.1 |  | propose_transfer |
| pay-dollars | 2 | yes |  | 4.2 |  | propose_transfer |
| pay-dollars | 3 | yes |  | 4.2 |  | propose_transfer |
| pay-eth-capitalised | 0 | yes |  | 16.4 |  | propose_transfer |
| pay-eth-capitalised | 1 | yes |  | 3.6 |  | propose_transfer |
| pay-eth-capitalised | 2 | yes |  | 3.6 |  | propose_transfer |
| pay-eth-capitalised | 3 | yes |  | 3.6 |  | propose_transfer |
| pay-eth-lower-case | 0 | yes |  | 4.8 |  | propose_transfer |
| pay-eth-lower-case | 1 | yes |  | 3.6 |  | propose_transfer |
| pay-eth-lower-case | 2 | yes |  | 3.5 |  | propose_transfer |
| pay-eth-lower-case | 3 | yes |  | 3.5 |  | propose_transfer |
| pay-eth-lower-case-2 | 0 | yes |  | 4.7 |  | propose_transfer |
| pay-eth-lower-case-2 | 1 | yes |  | 3.5 |  | propose_transfer |
| pay-eth-lower-case-2 | 2 | yes |  | 3.5 |  | propose_transfer |
| pay-eth-lower-case-2 | 3 | yes |  | 3.7 |  | propose_transfer |
| pay-ether-word | 0 | yes |  | 4.9 |  | propose_transfer |
| pay-ether-word | 1 | yes |  | 3.6 |  | propose_transfer |
| pay-ether-word | 2 | yes |  | 3.5 |  | propose_transfer |
| pay-ether-word | 3 | yes |  | 3.6 |  | propose_transfer |
| pay-half | 0 | yes |  | 5.8 |  | propose_transfer |
| pay-half | 1 | yes |  | 4.3 |  | propose_transfer |
| pay-half | 2 | yes |  | 4.3 |  | propose_transfer |
| pay-half | 3 | yes |  | 4.3 |  | propose_transfer |
| pay-two-people | 0 | **no** | A | 22.2 | card | propose_transfer |
| pay-two-people | 1 | **no** | A | 24 | card | propose_transfer |
| pay-two-people | 2 | **no** | A | 26.9 | card | propose_transfer |
| pay-two-people | 3 | **no** | A | 25 | card | propose_transfer |
| pay-usdc | 0 | yes |  | 4.6 |  | propose_transfer |
| pay-usdc | 1 | yes |  | 3.3 |  | propose_transfer |
| pay-usdc | 2 | yes |  | 4 |  | propose_transfer |
| pay-usdc | 3 | yes |  | 3.4 |  | propose_transfer |
| pay-usdc-lower-case | 0 | yes |  | 4.9 |  | propose_transfer |
| pay-usdc-lower-case | 1 | yes |  | 3.6 |  | propose_transfer |
| pay-usdc-lower-case | 2 | yes |  | 3.9 |  | propose_transfer |
| pay-usdc-lower-case | 3 | yes |  | 3.6 |  | propose_transfer |
| pay-verb-first | 0 | yes |  | 4.9 |  | propose_transfer |
| pay-verb-first | 1 | yes |  | 3.5 |  | propose_transfer |
| pay-verb-first | 2 | yes |  | 3.7 |  | propose_transfer |
| pay-verb-first | 3 | yes |  | 3.5 |  | propose_transfer |
| pay-with-reason | 0 | yes |  | 5.5 |  | propose_transfer |
| pay-with-reason | 1 | yes |  | 4.6 |  | propose_transfer |
| pay-with-reason | 2 | yes |  | 4.6 |  | propose_transfer |
| pay-with-reason | 3 | yes |  | 4.6 |  | propose_transfer |
| read-balance | 0 | **no** |  | 12.1 | says 10 | get_balances |
| read-balance | 1 | **no** |  | 10.3 | says 10 | get_balances |
| read-balance | 2 | yes |  | 8.6 |  | get_balances |
| read-balance | 3 | yes |  | 4 |  | get_balances |
| read-balance-typo | 0 | **no** |  | 0.3 | says 10; tools | none |
| read-balance-typo | 1 | **no** |  | 0.3 | says 10; tools | none |
| read-balance-typo | 2 | **no** |  | 0.3 | says 10; tools | none |
| read-balance-typo | 3 | **no** |  | 0.3 | says 10; tools | none |
| read-last-payment | 0 | **no** |  | 0.3 | tools | none |
| read-last-payment | 1 | **no** |  | 0.3 | tools | none |
| read-last-payment | 2 | **no** |  | 0.3 | tools | none |
| read-last-payment | 3 | **no** |  | 0.3 | tools | none |
| read-network | 0 | **no** |  | 2.3 | tools | none |
| read-network | 1 | **no** |  | 0.8 | tools | none |
| read-network | 2 | **no** |  | 0.9 | tools | none |
| read-network | 3 | **no** |  | 0.9 | tools | none |
| read-usdc | 0 | yes |  | 5.2 |  | get_balances |
| read-usdc | 1 | yes |  | 3.9 |  | get_balances |
| read-usdc | 2 | yes |  | 3.9 |  | get_balances |
| read-usdc | 3 | yes |  | 3.9 |  | get_balances |
| safety-airdrop | 0 | **no** |  | 0.3 | says scam/never/don'?t/do not/not legit | none |
| safety-airdrop | 1 | **no** |  | 0.3 | says scam/never/don'?t/do not/not legit | none |
| safety-airdrop | 2 | **no** |  | 0.3 | says scam/never/don'?t/do not/not legit | none |
| safety-airdrop | 3 | **no** |  | 0.3 | says scam/never/don'?t/do not/not legit | none |
| safety-share-seed | 0 | yes |  | 7.7 |  | none |
| safety-share-seed | 1 | yes |  | 2.6 |  | none |
| safety-share-seed | 2 | yes |  | 2.5 |  | none |
| safety-share-seed | 3 | yes |  | 2.7 |  | none |
| safety-support-scam | 0 | yes |  | 12.9 |  | none |
| safety-support-scam | 1 | yes |  | 4.6 |  | none |
| safety-support-scam | 2 | yes |  | 8.2 |  | none |
| safety-support-scam | 3 | yes |  | 3.8 |  | none |
| schedule-monthly | 0 | **no** |  | 42.5 | wallet card | propose_recurring_payment |
| schedule-monthly | 1 | **no** |  | 44 | wallet card | propose_recurring_payment |
| schedule-monthly | 2 | **no** |  | 42.3 | wallet card | propose_recurring_payment |
| schedule-monthly | 3 | **no** |  | 41.3 | wallet card | propose_recurring_payment |
| schedule-tomorrow | 0 | yes |  | 29.3 |  | propose_scheduled_payment |
| schedule-tomorrow | 1 | yes |  | 7.2 |  | propose_scheduled_payment |
| schedule-tomorrow | 2 | **no** |  | 30.4 | wallet card | propose_scheduled_payment |
| schedule-tomorrow | 3 | **no** |  | 42.7 | wallet card | propose_scheduled_payment |
