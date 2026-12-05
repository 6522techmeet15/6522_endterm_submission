# Setup prompt for an AI coding assistant

[docs](../../README.md) > [user-control](../README.md) > [install-and-updates](README.md) > setup_prompt

Copy everything below the line into Claude Code (or another coding assistant that can run terminal commands), started in an empty folder. Replace `<REPOSITORY_URL>` with the URL of this repository. The assistant checks your computer first, asks you how you want to use ETHPS, shows you what it will install before it installs it, sets ETHPS up, starts it, checks that it works, and tells you the steps that only you can do (MetaMask, API keys, passwords).

Read what it plans to run before you approve it. It never asks you to paste a key or password into the chat: you put those in a file or a page yourself.

---

Set up ETHPS, a wallet assistant for Ethereum, on this computer from its git repository, for testing. ETHPS has its own setup command (`./ethps setup`); your job is to check the computer, ask me the right questions, run that command with my answers, fix what it reports, and check the result. Work through the phases below in order. Run each command yourself, read its output, and stop and ask me whenever a phase says so or something fails in a way this prompt does not cover.

## Rules for the whole task

- **Test networks only.** Use the local chain (Anvil) or the Sepolia testnet. Never mainnet, never real funds.
- **No secrets in the chat.** Never ask me to paste an API key, password, private key or seed phrase into the chat, and never print one. When a key is needed, tell me which file and line to put it in, then check it is there without showing it (for example `grep -c '^LLM_API_KEY=.' .env`). The only key you may show is Anvil's first test account, which is public and holds fake ETH; `./ethps start` prints it.
- **Don't change the repository's code.** Don't edit tracked files, and don't commit or push. Setup itself writes `.env`, `ethps.local.toml` and `.ethps-local/`; leave those to the `./ethps` commands.
- **No `sudo` and no admin rights.** Setup installs everything for my user only. If something seems to need admin rights, stop and tell me.
- **Ask before large downloads.** Before the first install, show me what will be installed and roughly how much it downloads (phase 3), and wait for my yes.
- **Use the `./ethps` commands, not your own versions of them.** Don't install Node.js, Python packages, Ollama or Foundry by hand unless `./ethps setup` or `./ethps doctor` tells you to.
- On Windows, the commands are `ethps <command>` instead of `./ethps <command>`, run from the `source` folder in PowerShell or cmd.

## Phase 1: check the computer

Run these checks and keep the results; don't install anything yet.

1. **System:** operating system and version, and CPU type (`uname -sm` and `sw_vers` on macOS; on Windows, `systeminfo` or PowerShell). The chat page needs macOS 14 or newer on a Mac. zkAPI (a payment option for hosted models) works only on Linux x86-64 and macOS.
2. **Memory and graphics:** total RAM, and whether there is a GPU (`nvidia-smi` on Linux or Windows; Apple Silicon counts). The default local model `qwen3:8b` wants 16 GB of RAM; with less, plan on `qwen3:1.7b`.
3. **Free disk space** in my home folder. With a local model, setup needs about 16 GB free; with a hosted model, about 2 GB.
4. **Tools already installed**, with versions: `git`, `gh` (and `gh auth status`), `node` (22.14 or newer is needed), `uv`, `ollama`, `anvil` (Foundry), `docker`, `tor`, and `claude`, `codex` if present. Missing ones are fine: setup installs Node.js, uv, Ollama and Foundry itself.
5. **GitHub access:** the repository is private, so cloning needs my GitHub login (`gh auth login`, or git credentials I already have). If cloning fails for lack of access, tell me to log in myself, then wait. `gh` logged in is also needed for zkAPI, whose client comes from the repository's release.
6. **Ports in use:** check whether anything listens on 5173, 8000, 8001, 8002, 8545, 11434 (`ss -ltn`, `lsof -i`, or `netstat -ano` on Windows). `./ethps start` moves to a fallback port if one is taken, but tell me what you found.
7. **An earlier ETHPS:** look for `~/.local/share/ethps` (Windows: `%LOCALAPPDATA%\ethps`) and for an `ethps-repo` folder here. If one exists, ask me whether to reuse it, update it (`./ethps update`) or start fresh. Don't delete anything yourself.
8. **Browser:** whether Chrome, Brave, Firefox or Edge is installed. I need one with MetaMask for the chat page.

Then give me a short table of what you found, with anything that blocks setup marked.

## Phase 2: ask me how to set it up

Ask these together in one message, with your recommendation for each based on phase 1, and wait for my answers:

1. **Where will I use the assistant?** One or more of:
   - `chat`: ETHPS's own chat page in the browser (the default).
   - `claude`: inside Claude Code, as a plugin.
   - `codex`: inside the Codex CLI.
   - `desktop`: inside Claude Desktop.
   (Claude Code, Codex and Claude Desktop need to be installed already.)
2. **Which network?**
   - `anvil`: a local chain with fake ETH and nothing to sign up for. Recommend this for a first try.
   - `sepolia`: the public testnet. I need a MetaMask account with a little Sepolia test ETH from a faucet. Use a separate test account, never one that holds real funds.
3. **Which model?** Only for the chat page:
   - `ollama`: a local model, where nothing leaves the computer. Recommend `qwen3:8b` with 16 GB of RAM or more, `qwen3:1.7b` below that.
   - `openrouter`, `anthropic`, `openai` or `gemini`: a hosted model. Fast on any computer, but prompts leave the computer (ETHPS hides private values first), and I need an API key from that company. Test data only.
   - `zkapi`: a hosted model through OpenRouter, paid from a private deposit instead of an account. Sepolia only, Linux x86-64 or macOS, `gh` logged in, an access password, and a deposit in Sepolia ETH.
4. **Tor?** Only for the chat page, and only if Tor or Tor Browser is already running. It hides my internet address from the model company and the other services. Recommend no for a first try.
5. **Optional extras:**
   - An Etherscan key, so the assistant can read an account's on-chain history (Sepolia only).
   - A Google Safe Browsing key, to check links.
   I can add these later in `.env`; ask only whether I want them now.
6. **Run the offline test suite at the end?** It takes about 1.5 minutes and needs no model.

If an answer conflicts with phase 1 (for example, zkAPI on Windows, or a local model on 8 GB of RAM with `qwen3:8b`), say why and ask again.

## Phase 3: get the code and show the plan

1. Clone the repository unless I chose to reuse a copy: `git clone <REPOSITORY_URL> ethps-repo` (or `gh repo clone`). Every later command runs inside `ethps-repo/source` unless a step says otherwise.
2. Build the setup command from my answers, for example:
   - Chat page on Anvil with a local model: `./ethps setup --use chat --network anvil --model ollama --yes`
   - The same with the small model: add `--local-model qwen3:1.7b`
   - Claude Code on Anvil, no chat page: `./ethps setup --use claude --network anvil --yes`
   - Chat page on Sepolia with OpenRouter: `./ethps setup --use chat --network sepolia --model openrouter --yes`
   - Several places: `--use chat,claude`
   - With Tor: add `--tor`.
3. Run it first with `--plan` instead of `--yes`. This only lists each step and whether it is already done, and installs nothing. Show me the list, with the approximate download sizes (Ollama about 1.7 GB, `qwen3:8b` about 5.2 GB, `qwen3:1.7b` about 1.4 GB, JavaScript packages about 300 MB, Python packages about 250 MB, the document reader about 150 MB, Foundry about 140 MB). Wait for my yes.

## Phase 4: the steps only I can do, before setup

Tell me exactly what to do for each of these that applies, then wait until I say it's done, and check what you can:

- **A hosted model's API key:** if `ethps-repo/source/.env` doesn't exist, copy `.env.example` to `.env` yourself. Then tell me to open it and fill in one line, without quotes or spaces:
  - OpenRouter: `LLM_API_KEY=...`
  - Anthropic: `ANTHROPIC_API_KEY=...`
  - OpenAI: `OPENAI_API_KEY=...`
  - Gemini: `GEMINI_API_KEY=...`

  Setup keeps lines already in `.env` and fills in the rest. Check the key is there with `grep -c '^LLM_API_KEY=.' .env` (or the matching name); don't print it.
- **Optional keys** from phase 2: `ETHERSCAN_API_KEY=...` and `SAFE_BROWSING_API_KEY=...` in the same file. I can also set these later on the setup page (`./ethps setup-page`).
- **Tor:** Tor (port 9050) or Tor Browser (port 9150) must be running before setup. Check that one of those ports is open.
- **zkAPI:** `gh auth status` must show me logged in. I enter the access password and make the deposit later, in the page (phase 7).

## Phase 5: run setup

1. Run the setup command with `--yes`. It takes from a few minutes to half an hour, mostly the model download. Let it finish; don't stop it because it is quiet for a while. If your terminal tool has a time limit, run it in the background and check its output until it ends.
2. Read the summary at the end. Every step is either done, already there, or failed with a fix message. For each failed step:
   - Run `./ethps doctor` and follow what it says.
   - Common fixes:
     - zkAPI's client needs `gh` logged in.
     - Node.js older than 22.14: setup installs its own, so open a new shell and run setup again.
     - A hosted model's key is missing: back to phase 4.
     - The model download stopped: run setup again, and the download continues where it stopped.
     - A network that inspects HTTPS: setup retries with the system's certificates by itself.
     - The "light client" nodes and the MetaMask step are only warnings, not failures.
   - Then run the same setup command again. It skips what is done. After two failed tries at the same step, stop and show me the error.
3. Run `./ethps doctor` once more and show me its result. Everything I chose should be marked done.

## Phase 6: start it and check it works

For the chat page:

1. `./ethps start --background`, then `./ethps status`. Every service should answer: the page, the chat server, the document reader, and also Ollama with a local model and Anvil on Anvil. If one doesn't, show me `./ethps status` and the last lines of `.ethps-local/ethps.log`, and try `./ethps stop` then `./ethps start --background` once.
2. Check the page loads: `curl -s -o /dev/null -w '%{http_code}' http://localhost:5173` should print 200 (or the port `./ethps start` reported, if it moved).
3. Show me the lines `./ethps start` printed: the page's address, and on Anvil, the test account and network details.

For Claude Code, Codex or Claude Desktop: setup registered ETHPS there, and it runs a read-only copy in `~/.local/share/ethps/app/`.
- Claude Code: `claude plugin list` (or `claude mcp list`) should show `helloworld` or `ethps`.
- Codex: `codex mcp list`.
- Claude Desktop: ETHPS should appear in its settings after a restart.

Tell me to restart that app. The wallet page opens on its own at the first wallet request.

## Phase 7: what I do in the browser

Give me these steps, adjusted to my choices, as a checklist. You cannot do them for me:

1. **Install MetaMask** in my browser if it isn't there: https://metamask.io/download/
2. **On Anvil:**
   1. In MetaMask, add a network named "Anvil": RPC URL `http://127.0.0.1:8545` (or the port `./ethps start` printed), chain ID `31337`, currency ETH.
   2. Import Anvil's first test account with the key `./ethps start` printed. It's public and holds only fake ETH; never use it on a real network.
3. **On Sepolia:** use a separate MetaMask account for testing, switch MetaMask to Sepolia, and get a little test ETH from https://cloud.google.com/application/web3/faucet/ethereum/sepolia
4. **zkAPI:**
   1. Open Settings > zkAPI in the page and enter the access password.
   2. Fund the deposit with **Add money**.
   3. Wait for the note under the chat box to clear.
5. **Open http://localhost:5173, connect MetaMask, and try:**
   - "What is my balance?"
   - "Send 0.01 ETH to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8": on Anvil, that's the second test account. On Sepolia, use another address of mine.

   ETHPS shows a card to approve, then MetaMask asks to sign. Nothing is sent until I approve both.

Ask me to tell you what happened. If the chat answers with an error, run `./ethps status` and `./ethps doctor` and help me read them.

## Phase 8 (only if I said yes): the offline tests

1. In `ethps-repo/source`: `pnpm install`.
2. In `source/packages/agent` and in `source/packages/security/document_reader`: `uv sync --group dev`.
3. From `ethps-repo`: `tests/run.sh`. It takes about 1.5 minutes and writes `tests/results.json` and `tests/results.md`. It changes no tracked file except those two results files; don't commit them.
4. Tell me how many tests passed and failed, and how many are listed as open holes. Open holes are known gaps the repository keeps as tests, not setup problems.

## When you're done

Tell me, briefly:
- What was installed, and where (the repository folder, `~/.local/share/ethps`, the tools in my home folder).
- What is running, and on which ports.
- The everyday commands, all run in `ethps-repo/source`:
  - `./ethps start` (or the ETHPS icon) starts it.
  - `./ethps stop` stops it.
  - `./ethps status` shows what's running.
  - `./ethps doctor` checks the setup.
  - `./ethps model` and `./ethps network` show or change the model and network.
  - `./ethps update` gets a new version.
  - `./ethps uninstall` removes ETHPS and asks what else to remove.
- Anything that didn't work, or that I still have to do.
