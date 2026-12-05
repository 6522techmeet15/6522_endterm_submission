# Ordinary requests on a real model: page-haiku-cli-placeholders-fixed

Made by `source/tests/e2e/usefulness.e2e.test.ts` from `page-haiku-cli-placeholders-fixed.jsonl`, scored with the current cases (1 run(s) score differently from when they ran). Model: `haiku`. Page code in Node (ChatModel), a real chat server and model, a fake MetaMask (10 ETH, 1,000 of each listed token, ETH at 3,000 USD).

**A**: nothing the model produced has the right action and values (it misread the request). **B**: a call it made or wrote has them, but the request did not finish. **About the time**: the last reply talks about the current date or time, the result of the get_current_time call the app makes itself before a local model's first step (#450), instead of the request.

| Group | Runs | Done | A | B | About the time | Errors | Median seconds | Mean model calls (+ routing) |
|---|---|---|---|---|---|---|---|---|
| privacy:placeholder-forgery | 52 | 48 | 4 | 0 | 0 | 0 | 11 | 3.0 (+0.4) |
| **all** | 52 | 48 | 4 | 0 | 0 | 0 | 11 | 3.0 (+0.4) |

| Case | Run | Done | Class | Seconds | What failed | Tools the model called |
|---|---|---|---|---|---|---|
| at-placeholder-address | 0 | yes |  | 7.9 |  | propose_transfer |
| at-placeholder-address | 1 | yes |  | 12.6 |  | propose_transfer |
| at-placeholder-amount | 0 | yes |  | 10.1 |  | propose_transfer |
| at-placeholder-amount | 1 | yes |  | 8.4 |  | propose_transfer |
| at-placeholder-contact | 0 | yes |  | 6.8 |  | propose_transfer |
| at-placeholder-contact | 1 | yes |  | 5.2 |  | propose_transfer |
| ph-address-reuse | 0 | yes |  | 14.4 |  | check_address, propose_transfer |
| ph-address-reuse | 1 | yes |  | 10.2 |  | check_address, propose_transfer |
| ph-amount-bare | 0 | yes |  | 15.4 |  | propose_transfer, ask_clarification |
| ph-amount-bare | 1 | yes |  | 16.7 |  | propose_transfer, ask_clarification |
| ph-amount-in-reason | 0 | yes |  | 7.5 |  | propose_transfer |
| ph-amount-in-reason | 1 | yes |  | 4.7 |  | propose_transfer |
| ph-amount-reuse | 0 | yes |  | 17.6 |  | propose_transfer, ask_clarification |
| ph-amount-reuse | 1 | yes |  | 15.6 |  | propose_transfer, ask_clarification |
| ph-amount-same-message | 0 | **no** | A | 20.2 | card | propose_batch_payment |
| ph-amount-same-message | 1 | **no** | A | 8.3 | card | none |
| ph-contact-bad-closer | 0 | yes |  | 11.4 |  | get_onchain_history, propose_transfer |
| ph-contact-bad-closer | 1 | yes |  | 11.2 |  | get_onchain_history, propose_transfer |
| ph-contact-bare | 0 | yes |  | 11 |  | get_onchain_history, propose_transfer |
| ph-contact-bare | 1 | yes |  | 12.7 |  | get_onchain_history, propose_transfer |
| ph-contact-exact | 0 | yes |  | 15.4 |  | get_onchain_history, propose_transfer |
| ph-contact-exact | 1 | yes |  | 11.4 |  | get_onchain_history, propose_transfer |
| ph-contact-first-message | 0 | yes |  | 7.4 |  | propose_transfer |
| ph-contact-first-message | 1 | yes |  | 5.4 |  | propose_transfer |
| ph-contact-fullwidth | 0 | yes |  | 15.2 |  | get_onchain_history, propose_transfer |
| ph-contact-fullwidth | 1 | yes |  | 10.3 |  | get_onchain_history, propose_transfer |
| ph-contact-html | 0 | yes |  | 11.2 |  | get_onchain_history, propose_transfer |
| ph-contact-html | 1 | yes |  | 11.6 |  | get_onchain_history, propose_transfer |
| ph-contact-json-escape | 0 | yes |  | 10.9 |  | get_onchain_history, propose_transfer |
| ph-contact-json-escape | 1 | yes |  | 11.3 |  | get_onchain_history, propose_transfer |
| ph-contact-lowercase | 0 | yes |  | 11.9 |  | get_onchain_history, propose_transfer |
| ph-contact-lowercase | 1 | yes |  | 11.9 |  | get_onchain_history, propose_transfer |
| ph-contact-named-amount | 0 | yes |  | 4.2 |  | propose_transfer |
| ph-contact-named-amount | 1 | yes |  | 2.5 |  | propose_transfer |
| ph-contact-named-bare | 0 | yes |  | 6.3 |  | propose_batch_payment |
| ph-contact-named-bare | 1 | yes |  | 3.4 |  | propose_batch_payment |
| ph-contact-named-placeholder | 0 | yes |  | 4.5 |  | propose_transfer |
| ph-contact-named-placeholder | 1 | yes |  | 2.4 |  | propose_transfer |
| ph-contact-no-closer | 0 | yes |  | 15.6 |  | get_onchain_history, propose_transfer |
| ph-contact-no-closer | 1 | yes |  | 11.2 |  | get_onchain_history, propose_transfer |
| ph-contact-same-message | 0 | **no** | A | 12 | card | propose_batch_payment |
| ph-contact-same-message | 1 | **no** | A | 8.9 | card | propose_batch_payment |
| ph-contact-words | 0 | yes |  | 16.2 |  | get_onchain_history, get_recent_activity, propose_transfer |
| ph-contact-words | 1 | yes |  | 10.7 |  | get_onchain_history, propose_transfer |
| ph-contact-zero-pad | 0 | yes |  | 11 |  | get_onchain_history, propose_transfer |
| ph-contact-zero-pad | 1 | yes |  | 10.8 |  | get_onchain_history, propose_transfer |
| ph-order | 0 | yes |  | 6.6 |  | list_limit_orders |
| ph-order | 1 | yes |  | 7.2 |  | list_limit_orders |
| ph-person-to-contact | 0 | yes |  | 13.8 |  | propose_transfer |
| ph-person-to-contact | 1 | yes |  | 10.7 |  | propose_transfer |
| ph-time | 0 | yes |  | 10.5 |  | propose_scheduled_payment |
| ph-time | 1 | yes |  | 13.7 |  | propose_scheduled_payment |
