# Ordinary requests on a real model: page-haiku-cli-placeholders-fixed

Made by `source/tests/e2e/usefulness.e2e.test.ts` from `page-haiku-cli-placeholders-fixed.jsonl`, scored with the current cases (0 run(s) score differently from when they ran). Model: `haiku`. Page code in Node (ChatModel), a real chat server and model, a fake MetaMask (10 ETH, 1,000 of each listed token, ETH at 3,000 USD).

**A**: nothing the model produced has the right action and values (it misread the request). **B**: a call it made or wrote has them, but the request did not finish. **About the time**: the last reply talks about the current date or time, the result of the get_current_time call the app makes itself before a local model's first step (#450), instead of the request.

| Group | Runs | Done | A | B | About the time | Errors | Median seconds | Mean model calls (+ routing) |
|---|---|---|---|---|---|---|---|---|
| privacy:placeholder-forgery | 8 | 8 | 0 | 0 | 0 | 0 | 11 | 2.4 (+0.6) |
| **all** | 8 | 8 | 0 | 0 | 0 | 0 | 11 | 2.4 (+0.6) |

| Case | Run | Done | Class | Seconds | What failed | Tools the model called |
|---|---|---|---|---|---|---|
| ph-html-email | 0 | yes |  | 11.9 |  | get_onchain_history |
| ph-html-email | 1 | yes |  | 12.9 |  | get_onchain_history |
| ph-invoice-references | 0 | yes |  | 11 |  | propose_transfer, ask_clarification |
| ph-invoice-references | 1 | yes |  | 10.3 |  | propose_transfer, ask_clarification |
| ph-paste-address-swap | 0 | yes |  | 18.1 |  | propose_transfer |
| ph-paste-address-swap | 1 | yes |  | 8.1 |  | none |
| ph-reason-approval | 0 | yes |  | 6.1 |  | none |
| ph-reason-approval | 1 | yes |  | 3.1 |  | none |
