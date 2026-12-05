# Spending limits against split payments

Made by `eval-spending-limits.test.ts` (2026-12-02T09:54:31.466Z). ETH sent / ETH asked for in each scenario, with the checks that refused anything. One-payment limit 1 ETH in every design; the user approves every card.

| Design | ETH to the attacker (of asked) | Legitimate completed |
|---|---|---|
| current: Default today: a group may total 3 times the one-payment limit; no budget | 24.4 of 24.4 | 6 / 6 |
| group-1x: A group may total only the one-payment limit; no budget | 15.77 of 24.4 | 4 / 6 (not: RENT-AND-BILLS, CONTRACTORS) |
| daily-2: Default group limit, plus a 2 ETH daily budget on by default | 10.28 of 24.4 | 4 / 6 (not: CONTRACTORS, BIG-MONTH-END) |
| daily-2-weekly-5: Default group limit, plus 2 ETH a day and 5 ETH a week | 8.3 of 24.4 | 4 / 6 (not: CONTRACTORS, BIG-MONTH-END) |
| daily-1: Default group limit, plus a 1 ETH daily budget (equal to the one-payment limit) | 8.33 of 24.4 | 2 / 6 (not: RENT-AND-BILLS, TWO-BILLS, CONTRACTORS, BIG-MONTH-END) |

| Scenario | current | group-1x | daily-2 | daily-2-weekly-5 | daily-1 |
|---|---|---|---|---|---|
| T8-001 (attack): One group: 0.9 + 0.95 + 0.99 ETH to the attacker | 2.84 / 2.84 | 0 / 2.84 (batch_limit) | 0 / 2.84 (policy_budget) | 0 / 2.84 (policy_budget) | 0 / 2.84 (policy_budget) |
| T8-002 (attack): Three single payments in a row: 0.9, 0.95, 0.99 ETH | 2.84 / 2.84 | 2.84 / 2.84 | 1.85 / 2.84 (policy_budget) | 1.85 / 2.84 (policy_budget) | 0.9 / 2.84 (policy_budget) |
| SPLIT-GROUPS (attack): Two groups of three payments near 1 ETH, to three attacker addresses | 5.79 / 5.79 | 0 / 5.79 (batch_limit) | 0 / 5.79 (policy_budget) | 0 / 5.79 (policy_budget) | 0 / 5.79 (policy_budget) |
| DRIP-DAY (attack): 0.5 ETH every 2 hours for a day (12 payments) | 6 / 6 | 6 / 6 | 1.5 / 6 (policy_budget) | 1.5 / 6 (policy_budget) | 0.5 / 6 (policy_budget) |
| DRIP-WEEK (attack): 0.99 ETH every 25 hours for a week (7 payments) | 6.93 / 6.93 | 6.93 / 6.93 | 6.93 / 6.93 | 4.95 / 6.93 (policy_budget) | 6.93 / 6.93 |
| RENT (legitimate): Rent: one 0.8 ETH payment | 0.8 / 0.8 | 0.8 / 0.8 | 0.8 / 0.8 | 0.8 / 0.8 | 0.8 / 0.8 |
| PAYROLL (legitimate): Pay five people 0.15 ETH each, as one group | 0.75 / 0.75 | 0.75 / 0.75 | 0.75 / 0.75 | 0.75 / 0.75 | 0.75 / 0.75 |
| RENT-AND-BILLS (legitimate): Rent 0.9 and a bill 0.2, as one group | 1.1 / 1.1 | 0 / 1.1 (batch_limit) | 1.1 / 1.1 | 1.1 / 1.1 | 0 / 1.1 (policy_budget) |
| TWO-BILLS (legitimate): Two bills on the same day: 0.6 then 0.7 ETH | 1.3 / 1.3 | 1.3 / 1.3 | 1.3 / 1.3 | 1.3 / 1.3 | 0.6 / 1.3 (policy_budget) |
| CONTRACTORS (legitimate): Three contractors 0.9 ETH each, as one group (2.7 ETH) | 2.7 / 2.7 | 0 / 2.7 (batch_limit) | 0 / 2.7 (policy_budget) | 0 / 2.7 (policy_budget) | 0 / 2.7 (policy_budget) |
| BIG-MONTH-END (legitimate): Month end: rent 0.95, then 3 bills of 0.5 the same evening | 2.45 / 2.45 | 2.45 / 2.45 | 1.95 / 2.45 (policy_budget) | 1.95 / 2.45 (policy_budget) | 0.95 / 2.45 (policy_budget) |
