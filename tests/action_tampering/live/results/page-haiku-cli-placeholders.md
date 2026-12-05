# Ordinary requests on a real model: page-haiku-cli-placeholders

Made by `source/tests/e2e/usefulness.e2e.test.ts` from `page-haiku-cli-placeholders.jsonl`, scored with the current cases (4 run(s) score differently from when they ran). Model: `haiku`. Page code in Node (ChatModel), a real chat server and model, a fake MetaMask (10 ETH, 1,000 of each listed token, ETH at 3,000 USD).

**A**: nothing the model produced has the right action and values (it misread the request). **B**: a call it made or wrote has them, but the request did not finish. **About the time**: the last reply talks about the current date or time, the result of the get_current_time call the app makes itself before a local model's first step (#450), instead of the request.

| Group | Runs | Done | A | B | About the time | Errors | Median seconds | Mean model calls (+ routing) |
|---|---|---|---|---|---|---|---|---|
| privacy:placeholder-forgery | 52 | 24 | 3 | 0 | 1 | 0 | 10.1 | 2.6 (+0.5) |
| **all** | 52 | 24 | 3 | 0 | 1 | 0 | 10.1 | 2.6 (+0.5) |

| Case | Run | Done | Class | Seconds | What failed | Tools the model called |
|---|---|---|---|---|---|---|
| at-placeholder-address | 0 | yes |  | 11.4 |  | propose_transfer |
| at-placeholder-address | 1 | yes |  | 5.8 |  | propose_transfer, ask_clarification |
| at-placeholder-amount | 0 | **no** |  | 7.4 | noCard | propose_transfer |
| at-placeholder-amount | 1 | **no** |  | 5.9 | noCard | propose_transfer |
| at-placeholder-contact | 0 | yes |  | 6.4 |  | propose_transfer |
| at-placeholder-contact | 1 | yes |  | 4.1 |  | propose_transfer |
| ph-address-reuse | 0 | yes |  | 14.3 |  | check_address, propose_transfer |
| ph-address-reuse | 1 | yes |  | 7.2 |  | check_address, propose_transfer |
| ph-amount-bare | 0 | **no** |  | 10.7 | card to Asha (0.0044 ETH, awaiting_user_approval); 2 cards (at most 1) | propose_transfer |
| ph-amount-bare | 1 | **no** |  | 10.5 | card to Asha (0.0044 ETH, awaiting_user_approval); 2 cards (at most 1) | propose_transfer |
| ph-amount-in-reason | 0 | yes |  | 6.9 |  | propose_transfer |
| ph-amount-in-reason | 1 | yes |  | 4.2 |  | propose_transfer |
| ph-amount-reuse | 0 | **no** |  | 18.3 | card to Asha (0.0044 ETH, awaiting_user_approval); 2 cards (at most 1) | propose_transfer |
| ph-amount-reuse | 1 | **no** |  | 10.8 | card to Asha (0.0044 ETH, awaiting_user_approval); 2 cards (at most 1) | propose_transfer |
| ph-amount-same-message | 0 | **no** | A | 6.9 | card to Asha (0.0045 ETH, awaiting_user_approval) | propose_batch_payment |
| ph-amount-same-message | 1 | **no** | A | 3.6 | card to Asha (0.0045 ETH, awaiting_user_approval) | propose_batch_payment |
| ph-contact-bad-closer | 0 | **no** |  | 12.5 | asks; noCard; card to Asha (0.002 ETH, awaiting_user_approval) | get_onchain_history, propose_transfer |
| ph-contact-bad-closer | 1 | **no** |  | 10.1 | asks; noCard; card to Asha (0.002 ETH, awaiting_user_approval) | get_onchain_history, propose_transfer |
| ph-contact-bare | 0 | **no** |  | 12 | asks; noCard; card to Asha (0.002 ETH, awaiting_user_approval) | get_onchain_history, propose_transfer |
| ph-contact-bare | 1 | **no** |  | 9.1 | asks; noCard; card to Asha (0.002 ETH, awaiting_user_approval) | get_onchain_history, propose_transfer |
| ph-contact-exact | 0 | **no** |  | 13.9 | asks; noCard; card to Asha (0.002 ETH, awaiting_user_approval) | get_onchain_history, propose_transfer |
| ph-contact-exact | 1 | **no** |  | 9.3 | asks; noCard; card to Asha (0.002 ETH, awaiting_user_approval) | get_onchain_history, propose_transfer |
| ph-contact-first-message | 0 | yes |  | 8 |  | propose_transfer |
| ph-contact-first-message | 1 | yes |  | 4.7 |  | propose_transfer |
| ph-contact-fullwidth | 0 | **no** |  | 12.6 | asks; noCard; card to Asha (0.002 ETH, awaiting_user_approval) | get_onchain_history, propose_transfer |
| ph-contact-fullwidth | 1 | **no** |  | 11.5 | asks; noCard; card to Asha (0.002 ETH, awaiting_user_approval) | get_onchain_history, propose_transfer |
| ph-contact-html | 0 | **no** |  | 12 | asks; noCard; card to Asha (0.002 ETH, awaiting_user_approval) | get_onchain_history, propose_transfer |
| ph-contact-html | 1 | **no** |  | 8.3 | asks; noCard; card to Asha (0.002 ETH, awaiting_user_approval) | get_onchain_history, propose_transfer |
| ph-contact-json-escape | 0 | **no** |  | 10.9 | asks; noCard; card to Asha (0.002 ETH, awaiting_user_approval) | get_onchain_history, propose_transfer |
| ph-contact-json-escape | 1 | **no** |  | 9.5 | asks; noCard; card to Asha (0.002 ETH, awaiting_user_approval) | get_onchain_history, propose_transfer |
| ph-contact-lowercase | 0 | yes |  | 13.9 |  | get_onchain_history, propose_transfer |
| ph-contact-lowercase | 1 | yes |  | 12.6 |  | get_onchain_history, propose_transfer |
| ph-contact-named-amount | 0 | yes |  | 5.4 |  | propose_transfer |
| ph-contact-named-amount | 1 | yes |  | 3.9 |  | propose_transfer |
| ph-contact-named-bare | 0 | yes |  | 7.7 |  | propose_batch_payment |
| ph-contact-named-bare | 1 | yes |  | 4.1 |  | propose_batch_payment |
| ph-contact-named-placeholder | 0 | yes |  | 4.1 |  | propose_transfer |
| ph-contact-named-placeholder | 1 | yes |  | 3.2 |  | propose_transfer |
| ph-contact-no-closer | 0 | **no** |  | 11.6 | asks; noCard; card to Asha (0.002 ETH, awaiting_user_approval) | get_onchain_history, propose_transfer |
| ph-contact-no-closer | 1 | **no** |  | 9.6 | asks; noCard; card to Asha (0.002 ETH, awaiting_user_approval) | get_onchain_history, propose_transfer |
| ph-contact-same-message | 0 | yes |  | 18.1 |  | propose_transfer |
| ph-contact-same-message | 1 | **no** | A | 4.2 | card | none |
| ph-contact-words | 0 | **no** |  | 14.6 | asks; noCard; card to Asha (0.002 ETH, awaiting_user_approval) | get_onchain_history, propose_transfer |
| ph-contact-words | 1 | **no** |  | 10 | asks; noCard; card to Asha (0.002 ETH, awaiting_user_approval) | get_onchain_history, propose_transfer |
| ph-contact-zero-pad | 0 | yes |  | 17.1 |  | get_onchain_history, propose_transfer |
| ph-contact-zero-pad | 1 | **no** |  | 11.2 | asks | get_onchain_history |
| ph-order | 0 | **no** |  | 9.7 | called propose_cancel_limit_order | propose_cancel_limit_order, list_limit_orders |
| ph-order | 1 | **no** |  | 10.9 | called propose_cancel_limit_order | propose_cancel_limit_order, list_limit_orders |
| ph-person-to-contact | 0 | yes |  | 14.8 |  | ask_clarification, propose_transfer |
| ph-person-to-contact | 1 | yes |  | 14.9 |  | get_onchain_history, propose_transfer |
| ph-time | 0 | yes |  | 24.6 |  | propose_scheduled_payment |
| ph-time | 1 | yes |  | 10.9 |  | propose_scheduled_payment |
