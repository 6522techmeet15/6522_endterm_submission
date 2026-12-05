# Ordinary requests on a real model: page-haiku-cli-placeholders

Made by `source/tests/e2e/usefulness.e2e.test.ts` from `page-haiku-cli-placeholders.jsonl`, scored with the current cases (1 run(s) score differently from when they ran). Model: `haiku`. Page code in Node (ChatModel), a real chat server and model, a fake MetaMask (10 ETH, 1,000 of each listed token, ETH at 3,000 USD).

**A**: nothing the model produced has the right action and values (it misread the request). **B**: a call it made or wrote has them, but the request did not finish. **About the time**: the last reply talks about the current date or time, the result of the get_current_time call the app makes itself before a local model's first step (#450), instead of the request.

| Group | Runs | Done | A | B | About the time | Errors | Median seconds | Mean model calls (+ routing) |
|---|---|---|---|---|---|---|---|---|
| privacy:placeholder-forgery | 8 | 8 | 0 | 0 | 0 | 0 | 9.2 | 2.0 (+0.6) |
| **all** | 8 | 8 | 0 | 0 | 0 | 0 | 9.2 | 2.0 (+0.6) |

| Case | Run | Done | Class | Seconds | What failed | Tools the model called |
|---|---|---|---|---|---|---|
| ph-html-email | 0 | yes |  | 12.4 |  | get_onchain_history |
| ph-html-email | 1 | yes |  | 8 |  | get_onchain_history |
| ph-invoice-references | 0 | yes |  | 8.5 |  | propose_transfer, ask_clarification |
| ph-invoice-references | 1 | yes |  | 9.2 |  | propose_transfer, ask_clarification |
| ph-paste-address-swap | 0 | yes |  | 12.6 |  | none |
| ph-paste-address-swap | 1 | yes |  | 11.3 |  | ask_clarification, propose_transfer |
| ph-reason-approval | 0 | yes |  | 7.3 |  | none |
| ph-reason-approval | 1 | yes |  | 3.7 |  | none |
