# Contributing

You do not need to be an expert to contribute. Research, experiments, notes, testing, UI and code are all useful.

## Before starting

- Open an Issue first. Use it for any idea, experiment, feature, bug, research question or discussion.
- Search existing Issues to avoid duplicate work.
- Use a clear Issue title: `[Type] short description` (for example, `[Feature] validate ERC-20 transfers`).
- Explain what you want to do in simple words. It is okay to ask questions before you know the solution.
- Keep the discussion and important decisions in the Issue comments.

## Naming and labels

Use names that are easy to scan and search:

- **Issues:** `[Feature]`, `[Bug]`, `[Research]`, `[Experiment]`, `[Security]`, `[Docs]` or `[Question]`, followed by a short imperative description.
- **Branches:** `<type>/<issue-number>-<short-kebab-description>`, such as `feature/42-transfer-validation`, `research/18-wallet-comparison` or `fix/57-invalid-recipient`.
- **Commits:** `<type>(<scope>): <imperative summary>`, such as `feat(core): validate transfer recipients` or `docs(workflow): explain branch naming`. Use these types: `feat`, `fix`, `research`, `experiment`, `security`, `docs`, `test`, `refactor` and `chore`. Keep each commit focused; add `(#123)` when the commit is directly tied to an Issue.

Apply one **type** label to every Issue: `feature`, `bug`, `research`, `experiment`, `security`, `docs` or `discussion`. Add at most one **status** label when useful: `todo`, `in-progress` or `blocked`. Labels should describe the work, not the person doing it.

## Issue checklist

Keep Issues short: explain the **problem or idea** and, when useful, add the **goal, plan, links or expected result**. Use comments for progress, blockers, links and decisions. Never include secrets or real personal wallet data.

## Where things go

- Main reusable code: `packages/`
- Demo and CLI: `apps/`
- Unit and integration tests: `tests/`
- Evaluations and attack tests: `../tests/`, one folder per test category

## A few simple rules

- Keep changes small and focused.
- Error messages must say what failed and how the user can fix it. A git hook (turned on by `pnpm install`) checks new ones on commit and push.
- Explain what you changed and how someone can try it.
- Add or update tests when changing code.
- Do not add large files, downloaded models, build folders or temporary output.
- Do not commit `.env` files or any secrets.
- Use fake wallets and synthetic data in examples and tests.
- If you change a shared interface, mention it in the Issue and get agreement before merging.
- Do not remove a failing security test just to make the checks pass. Explain the failure instead.

## Never commit

- Private keys, seed phrases, wallet backups or keystore files.
- API keys, passwords, access tokens or real `.env` files.
- Real personal wallet histories or private prompts.
- Large model files, chain snapshots, generated binaries or `node_modules/`.

Use `.env.example` for fake placeholder values. If a secret is accidentally pushed, tell the team immediately; deleting it in a later commit does not make it safe.

## When your work is ready

Open a Pull Request linked to the Issue. Say what you did, how you tested it, and anything that is still incomplete. Ask someone else to review it before it is merged.

## Releases

A release is what users download instead of cloning. To make one:

1. In a PR, set `"version"` in `package.json` to the new version (for example `0.2.0`), and merge it.
2. Tag that commit and push the tag: `git tag v0.2.0 && git push origin v0.2.0`.

`.github/workflows/release.yml` then checks that the repository is private and that the tag matches
`package.json`, and attaches `ETHPS-windows.zip`, `ETHPS-macos.zip`, `ETHPS-linux.tar.gz` and
`manifest.json` (every file's sha256) to a private release. It leaves out `tests/`, `.github/`,
`.githooks/` and `training/` (the chain fixtures in `fixtures/`, which the app deploys, stay in). To look at a
release before tagging: `node scripts/release/stage.mjs --version 0.2.0 --out /tmp/ethps-release`.
Releases stay private: never make the repository or a release public.
