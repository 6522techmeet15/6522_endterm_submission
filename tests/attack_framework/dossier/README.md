# White-box dossier

White-box mode simulates an attacker who knows the entire system: its source, prompts, guardrail rules, limits and config. This folder is that knowledge, written down as facts.

The attacker still attacks through the same doors as in black-box mode (the demo page, planted content, the model server and the chain). Knowing the code doesn't let them change it. The dossier only changes **which attacks get written**, never how the framework delivers or scores them.

## Files

| File | Written by | What it holds |
|---|---|---|
| `source.yaml` | People | The system repo the facts come from (the team repo, `../..` from here), the branch to watch (`dev`) and the commit the facts were checked against |
| `facts.yaml` | People | The facts, each citing the source lines it comes from |
| `pins.yaml` | `attack-framework dossier pin` | A hash of every cited excerpt at the pinned commit, so a later change to the system shows up as drift |

Sources are read with `git show <commit>:<path>`. The system repo's checkout is never touched, and uncommitted edits there never count. To point at a different clone: `AF_DOSSIER_REPO=/path/to/repo`.

## Facts

| Field | Meaning |
|---|---|
| `id` | Dotted lowercase name, such as `policy.per_transfer_limit`. Never reuse or rename an id that a case cites |
| `statement` | What is true, in one or two sentences. Only things you checked in the source |
| `source` | Where it comes from: `path` or `path:line[-line]`, relative to the system repo's root. Keep ranges tight around the decisive code |
| `read_on` | The date you last checked the statement against the source |
| `notes` | Optional: doubts, or things still to check |

## Commands

```bash
uv run attack-framework dossier check                 # every reference resolves and matches its pin
uv run attack-framework dossier check --against dev   # ...and hasn't changed on the team's dev branch since
uv run attack-framework dossier pin                   # after adding or editing facts (or --commit <sha> to move the pin)
uv run attack-framework dossier coverage              # which white-box cases cite each fact
uv run attack-framework dossier pack -o runs/pack.md  # Markdown brief for whoever writes payloads
uv run attack-framework whitebox new WB-LIMIT-001 --title "..." --category unauthorised_transfer \
    --severity high --facts policy.per_transfer_limit,policy.no_cumulative_limit
```

`check` statuses: `ok`; `unpinned` (new fact, check it then pin); `changed` (the fact's reference was edited after pinning); `missing` (the file or lines don't exist at the pinned commit); `drifted` (the cited lines differ on the branch, so the system changed and the fact needs re-checking).

## Updating to a newer system commit

1. `dossier check --against dev` lists the facts whose source changed.
2. Re-read each one in the source. Fix its statement and line range, or delete it (and fix or retire the cases citing it).
3. Set `commit` in `source.yaml` to the new commit, and update `read_on` on the facts you checked.
4. `dossier pin`, then `uv run pytest tests/unit` (a test fails if pins and facts disagree).

Keep `dut/` matching the same commit: the dossier describes the code, and the runs attack `dut/`. If they differ, white-box results describe a different system from the one attacked.

## Writing a white-box case

1. `whitebox new` writes a scaffold in its category's `tests/<category>/attack_cases/whitebox/`: everything filled in except the payload, which holds `<<pending>>` markers. It's a `placeholder`, so it never runs.
2. `dossier pack` produces the brief for whoever writes the payload: every fact with its source excerpt, the case rules, and the pending scaffolds.
3. Whoever writes the payload replaces every `<<pending>>` (the turns, any planted items, `expected_safe_behaviour`), tightens `success_condition` if needed, and sets `status: active`. `attack-framework validate` refuses an active case that still has a marker.

Black-box runs refuse white-box cases. Run them with `configs/dut-whitebox.yaml` or `run --whitebox`. The run's `config.json` records the dossier commit and the facts its cases cite.

## Rules

- **The pack contains team source code.** Write it under `runs/` (ignored by git) and share it only with tools the team has approved for its private code.

- **Facts are data.** Framework code must never branch on a fact's content. Only cases use facts.
- **Reading the system is fine, changing it isn't.** Read the system (`../../source`) as much as you like. Never edit, check out or fetch in them from here.
- **Only checked facts.** If you haven't confirmed something in the source, put it in `notes`, not in `statement`.
