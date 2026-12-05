# Development

[docs](../README.md) > development

## Repository layout

The repository follows the end-term submission layout: the system in `source/`, its tests by category in `tests/`, and this documentation in `docs/`.

| Folder | Holds |
|---|---|
| [source/apps/web](../../source/apps/web) | the wallet page |
| [source/apps/mcp](../../source/apps/mcp) | the MCP server for Claude Code, Codex and Claude Desktop |
| [source/packages/core](../../source/packages/core) | wallet logic, checks, intent layer, controller (TypeScript, no UI) |
| [source/packages/adapters](../../source/packages/adapters) | wallets, session keys, chain RPC, CoW order book |
| [source/packages/agent](../../source/packages/agent) | the chat server, guardrails, span reader, model picker, local storage (Python) |
| [source/packages/security/document_reader](../../source/packages/security/document_reader) | the document reader (Python) |
| [source/packages/contracts](../../source/packages/contracts) | JSON rules shared by TypeScript and Python |
| [source/packages/shared](../../source/packages/shared) | shared config, settings schema, errors, the local-chain guard |
| [source/scripts](../../source/scripts) | the `ethps` command, chain setup, releases, the local zkAPI stack |
| [source/training](../../source/training) | fine-tuning the scope guard, the span tagger and the document reader's injection model |
| [source/tests](../../source/tests) | unit and integration tests, mirroring the folders above |
| [source/fixtures](../../source/fixtures) | contract fixtures for the local chain |
| [tests](../../tests/README.md) | tests by the submission's five categories, their results, and the attack framework |
| `.github/workflows` (development repository only, not in this submission) | CI, mutation testing, secret scan, releases |
| [docs](../README.md) | this documentation |

## Commands

Run these inside `source/`:

```bash
pnpm install                 # JavaScript packages (also turns on the git hooks)
pnpm typecheck && pnpm lint
pnpm test                    # TypeScript tests
pnpm test:mutation           # Stryker mutation testing
(cd packages/agent && uv sync --locked --group dev && uv run pytest -q ../../tests/agent)
pnpm anvil                   # local chain; pnpm deploy:* for test token, price feed, Uniswap, CoW, delegation
```

The category tests and their results file run from the repository root:

```bash
tests/run.sh                          # offline, about 1.5 minutes; writes tests/results.json and tests/results.md
tests/run-real-model.sh --model qwen3:8b   # a real model; adds its part to the same files (a few hours)
```

CI runs after every push to `dev` (each merged pull request) and by hand (Actions > Run workflow), not on feature branches or pull requests, so run `pnpm typecheck`, `pnpm lint` and `pnpm test` yourself before opening one.

More in [self-testing](../attack-resistance/self-testing/README.md). To start each server by hand, see the table in [setup](../README.md#starting-each-server-by-hand).

## Rules

How to open issues, name branches and commits, and make a release: [CONTRIBUTING.md](../../source/CONTRIBUTING.md). The page's own rules: [apps/web/README.md](../../source/apps/web/README.md). Test accounts and synthetic data only; never a real key, seed phrase or personal data.

## Keeping these docs right

[docs.test.ts](../../source/tests/docs/docs.test.ts) runs with `pnpm test` and fails when:

- a relative link in `docs/` points at a file or folder that does not exist, or
- a check id in `CheckId` ([checks.ts](../../source/packages/core/validation/checks.ts)) or an automatic-payment check is not described in [checks](../intent-and-signing/checks/README.md).

When you move code, add a check, or rename a page, fix the docs in the same pull request.
