# The `ethps` command

[docs](../../README.md) > [architecture](../README.md) > ethps-command

`./ethps` (Windows: `ethps`) installs, runs, updates and checks ETHPS ([cli.mjs](../../../source/scripts/ethps/cli.mjs)). Node 22.14 or later, no other dependencies.

| Command | Does |
|---|---|
| `setup`, `setup-page` | ask how you will use ETHPS (terminal or browser), including whether to go through Tor ([tor.mjs](../../../source/scripts/ethps/tor.mjs)), install only what that needs; with the zkAPI model, download its client ([zkapi-client.mjs](../../../source/scripts/ethps/zkapi-client.mjs)) ([plan.mjs](../../../source/scripts/ethps/plan.mjs), [components.mjs](../../../source/scripts/ethps/components.mjs)) |
| `start`, `start --background`, `status`, `stop` | run what your setup needs, with port fallbacks; record only start and stop events ([run-state.mjs](../../../source/scripts/ethps/run-state.mjs)) |
| `open` | what the desktop icon runs: start in the background if needed, open the page (the private browser window when a proxy is set) |
| `install` | the read-only installed copy, registered with Claude Code, Codex and Claude Desktop ([install.mjs](../../../source/scripts/ethps/install.mjs)) |
| `update` | from a private release, every file checked against its manifest ([release.mjs](../../../source/scripts/ethps/release.mjs)) |
| `model`, `network` | change the model or network, installing only what the new choice needs |
| `browser` | the private browser window through Tor ([browser.mjs](../../../source/scripts/ethps/browser.mjs)) |
| `shortcuts` | make or remove the desktop icon |
| `doctor`, `version` | check the setup and say how to fix what is missing; show the version and commit |
| `zkapi setup/up/down/status` | the local zkAPI test stack (Linux x86-64 with Docker only) |
| `uninstall`, `uninstall-page` | remove the installed copy, the icon and the assistant entries, asking what to keep, in the terminal or the browser ([uninstall.mjs](../../../source/scripts/ethps/uninstall.mjs)) |

`ethps start` also runs the control server behind Settings > System ([control.mjs](../../../source/scripts/ethps/control.mjs)).

Releases are built by a `release.yml` workflow in the development repository (not included in this submission), which first checks the repository is private.

Back to [architecture](../README.md).
