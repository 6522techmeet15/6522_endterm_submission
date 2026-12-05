---
name: install-helloworld
description: Install, update or check this repository's wallet assistant (helloWorld / ETHPS) with its `ethps` command, including the MCP server that lets Codex read the wallet and propose payments. Use when the user asks to install, set up, add, enable, update, upgrade, repair or check helloWorld, ETHPS, "the wallet MCP" or "this repo's MCP", including requests like "install helloWorld mcp and use it" or "update helloWorld".
---

# Install, update and check helloWorld (ETHPS) from Codex

The repository has one command for this, `ethps` (`./ethps` on Linux and macOS, `ethps.cmd` on Windows).
Use it instead of running the steps by hand. Your shell has no terminal, so
always pass answers as options; the command never asks questions when options are given.

`ethps setup --use codex` registers the MCP server `apps/mcp/server.ts` of the installed copy (see
"The installed copy" below) in the user's Codex config (`codex mcp add ethps ...`, with the copy's
absolute path, which stays in `~/.codex/config.toml` only) and sets `tool_timeout_sec = 120` for it,
because a payment call waits for the user's approval. A Codex plugin is not used: Codex copies plugins
into its cache, which breaks pnpm's `node_modules` and misses `ethps update`.

Rules:

- Never read or print `.env` (it holds tokens and API keys). Never pass an API key as an option.
- Never run `./ethps update` unless the user asked to update. Nothing updates automatically.
- To start the chat page, run `./ethps start --background`: it returns once everything answers. Never run
  `./ethps start` without it (it keeps running until Ctrl+C). `./ethps status` shows what runs, `./ethps stop` stops it.
- Never change files in ETHPS's installed copy (`~/.local/share/ethps/app/`, `%LOCALAPPDATA%\ethps\app\` on
  Windows) or in the clone to get a payment through: when a limit or check stops one, tell the user why.
  If ETHPS says files of its installed copy were changed, run `./ethps install` to restore them.
- When a step needs the user's password (sudo), a typed secret, or a question only a terminal can ask,
  tell the user to run `./ethps setup` in their own terminal, and stop.

## Install

1. **Find the repository.** `git rev-parse --show-toplevel` from the current folder gives the top of the
   clone; the command is in its `source/` folder, so `<root>` is `<top>/source` (check that `<root>/ethps`
   exists; an older clone has it at `<top>/ethps`). If neither exists, ask the user for the folder of their
   clone. Run the commands below from `<root>` (on Windows, `ethps.cmd` instead of `./ethps`).
2. **Choose.** Unless the user already said, ask in one message:
   - Network: **Sepolia** (default; needs a little free test ETH) or **Anvil** (local chain, installs Foundry).
   - Also the app's own chat page? Default **no** (Codex is the assistant). If yes: model (`ollama`
     local, or `openrouter` / `anthropic` / `openai` / `gemini` hosted, which needs an API key, or `zkapi`,
     which needs the user's own zkAPI client running) and document reader (no unless they ask). For `ollama`,
     `--local-model <name>` uses a model already in Ollama instead of downloading the default.
3. **Show the plan.** `./ethps setup --use codex --network <sepolia|anvil> --plan` (add `,chat` to
   `--use` and `--model` for the chat page; it always sets up the document reader). Tell the user, briefly, what is
   marked `+` (will be installed). If Node is missing, the output says so: tell the user to run
   `./ethps setup` in a terminal so it can install Node, then continue.
4. **Install** with the same options plus `--yes`. Read the output:
   - It ends with "Setup finished." or "Everything is already set up.": go to step 5.
   - "Setup stopped here.": tell the user the message on the line before it (it says what to do). For a
     hosted model's API key or Ollama on
     Linux (asks for a password), tell the user to run `./ethps setup` in their own terminal.
5. **Tell the user the one step only they can do**, then stop: the tools load when a new Codex session
   starts. Then they can ask for wallet things ("pay 0.01 ETH to rahul"). On the first wallet request a
   tab opens at `http://127.0.0.1:5180`: connect MetaMask there and approve payments on its cards. On
   Windows, have the browser already open before that request: Codex closes everything the server
   started when the session ends, which may include a browser it had to launch. If `setup` said
   MetaMask was not found, it opened MetaMask's download page: remind them to add it. If they chose the
   chat page, run `./ethps start --background`.

## Change the model or network (only when asked)

`./ethps model` shows the chat page's model; `./ethps model <ollama|openrouter|anthropic|openai|gemini|zkapi>
[--name <model id>] --yes` changes it, and `./ethps network <sepolia|anvil> --yes` changes the network.
Each installs only what the new choice needs, saves it, and restarts ETHPS if it runs in the background.
A new API key can't be passed as an option: when the output asks for one, tell the user to run the same
command themselves in their own terminal. Never switch to `claude_cli`.

## Update (only when asked)

Run `./ethps update`. It refuses when the clone has changed files (tell the user; do not discard their
changes), pulls the latest version of the branch, redoes only the setup steps that changed, and lists
what is new and what to restart. Pass on that list; for Codex, a new session picks up the new version.
If it says "The new version needs more setup", run the install steps above with the user's existing
choices (`./ethps doctor` shows them).

In an installed copy or an unpacked download (no git), `./ethps update` installs the latest release
instead: it needs `gh` installed and logged in, and asks first (`--yes` skips that). Without `gh` it
names the Releases page: pass that on. Never ask the user for a GitHub token.

## The installed copy

The MCP server does not run from the clone. `setup` (and `./ethps install`) copies the version to a
read-only folder, `~/.local/share/ethps/app/<version>/` (`%LOCALAPPDATA%\ethps\app\` on Windows), and
registers that copy, so an assistant working in the clone cannot change the code that checks it. The
user's settings (`.env`, `ethps.local.toml`) stay in the clone. The copy checks its files each time it
starts and stops when one was changed. After the user changes the code in the clone, run `./ethps
install` so the MCP server uses the change (then reload, as in step 5).

## Check or repair

`./ethps doctor` lists every part of the user's setup with ✓ or ✗ and how to fix each ✗. To fix, run
`./ethps setup` with the choices it shows (step 3 onwards). `./ethps version` shows the version and commit.

## Remove

Run `./ethps uninstall --yes`. It removes the installed copy, the ETHPS icon and ETHPS's entries in Claude
Code, Codex and Claude Desktop, and keeps the user's data, local models and tools. Remove more only when the
user asks: `--remove-data=settings,contacts,chats`, `--remove-models=<name>,<name>`,
`--remove-tools=ollama,foundry,node`. Without `--yes` it asks in a terminal; the user can also double-click
**Uninstall ETHPS** or use Settings > System > Uninstall.
