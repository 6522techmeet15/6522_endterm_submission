# helloWorld

ETHPS: a wallet assistant for Ethereum. An AI assistant (Claude Code, Codex, Claude Desktop, or ETHPS's
own chat page) reads your wallet and prepares payments; only you approve them, in the page and in MetaMask.

The model can read and propose. It cannot sign or send. Every proposal is checked by code on your own
computer, shown to you on a card, and signed only by you in your wallet. Private values are hidden from
hosted models, and the whole thing can run on a local model with nothing leaving your machine.

## Documentation

The full documentation starts at **[docs/README.md](../docs/README.md)** (at the repo root). Each folder there links to the
ones under it.

| Topic | What it covers |
|---|---|
| [Overview](../docs/overview/README.md) | how the parts fit together |
| [User control](../docs/user-control/README.md) | you run it and hold the keys; no team server |
| [Privacy](../docs/privacy/README.md) | what stays local and what each outside party sees |
| [Intent and signing](../docs/intent-and-signing/README.md) | how a proposal is checked before anything is signed |
| [Attack resistance](../docs/attack-resistance/README.md) | injection, malicious documents and sites, our own attack tests |
| [Features](../docs/features/README.md) | everything a user can do |
| [Architecture](../docs/architecture/README.md) | each program, what it talks to and what it may do |
| [Development](../docs/development/README.md) | repo layout, tests, contributing |
| [Components](../docs/components.md) | what we reused, what we built, and what each part can see and sign |
| [Failure analysis](../docs/failure_analysis.md) | what fails, why, and what is still weak |

## Install (no terminal)

Download one file for your system from this repository's **Releases** page. Two kinds hold the same ETHPS:

| | Windows | macOS | Linux |
|---|---|---|---|
| **Installer** (recommended) | `ETHPS-Setup.exe` | `ETHPS-macos-app.zip`: open it, drag ETHPS to Applications | `ETHPS-x86_64.AppImage`: allow it to run as a program |
| **Folder** | `ETHPS-windows.zip` | `ETHPS-macos.zip` | `ETHPS-linux.tar.gz` |

1. Start the installer, or unpack the folder and double-click **Install ETHPS** in it (`Install ETHPS.cmd`
   on Windows, `Install ETHPS.command` on macOS, `Install ETHPS.sh` on Linux). Both run the same setup.
2. The setup opens in your browser. Choose how you will use ETHPS and click **Install**. Keep the small
   window that opened with it until setup says it is finished.
3. After that, the installer's **ETHPS** icon (and, with the chat page, the ETHPS icon setup makes on your
   desktop and in the app menu) opens the wallet page.

For the chat page you choose a model: a local one with Ollama (private), a hosted one with your API key
(OpenRouter, Anthropic, OpenAI or Google Gemini; use test data only), or zkAPI on Sepolia, which needs
zkAPI's access password and a deposit of Sepolia test ETH (setup installs its client on Linux x86-64 and
Apple Silicon Macs). An Ollama model you already have can be used instead of downloading one. The chat
page's small models and the zkAPI client are downloaded during setup with [gh](https://cli.github.com), so
install it and run `gh auth login` first, with an account that can open this repository.

It installs Node.js for your user if it is missing, and the local chain (Foundry) or local model
runtime (Ollama) if you choose them, all from their official downloads, checked, and without admin
rights or a password. It checks every file against the release's
`manifest.json`, and installs a read-only copy in `~/.local/share/ethps` (`%LOCALAPPDATA%\ethps` on
Windows). Your settings stay in its `data` folder.

**The first time, your system warns you**, because the installer files are not code-signed:

- **Windows** (SmartScreen, "Windows protected your PC"): click **More info**, then **Run anyway**.
- **macOS** ("Install ETHPS.command" or "ETHPS" Not Opened, or "Apple could not verify… is free of malware"):
  click **Done**, open **System Settings > Privacy & Security**, scroll to Security, click **Open Anyway**
  next to the message, confirm with your password or Touch ID, then **Open Anyway** again. Since macOS 15,
  right-click > Open no longer gets past this warning.
- **Linux**: if double-clicking opens it in an editor, right-click it and choose **Run as a Program**
  (or **Run in Terminal**), or allow executing it under Properties, Permissions.

**Upgrade:** start the new version's installer, or unpack the new folder and double-click Install ETHPS
again; it offers to upgrade with your saved choices and keeps the version before for going back. Or use
**Check for updates** in Settings > System (it needs gh logged in).

**Uninstall:** Settings > System > **Uninstall…**, or double-click **Uninstall ETHPS** in the unpacked
folder (it opens a page in your browser, as Install ETHPS does), Apps & Features on Windows with the
installer, or `./ethps uninstall`. It removes the installed copy, the ETHPS icon and ETHPS's entries in
Claude Code, Codex and Claude Desktop. It asks about the rest one part at a time and keeps whatever you do
not tick: your settings, contacts and chat history; each Ollama model on the computer; and Ollama, Foundry
and Node.js if ETHPS installed them.

## From a clone (developers)

`./ethps setup` (Windows: `ethps setup`) asks the same questions in the terminal: where the assistant runs,
the network, and for the chat page the model (including one already in Ollama) and the document reader.
`./ethps setup --use … --network … --model … --yes` takes them as options for scripts and AI assistants
(`./ethps help` lists them). API keys are asked for in the terminal, never passed as options. The optional
settings (Etherscan, Safe Browsing, a proxy, your own RPC) are on the browser setup, `./ethps setup-page`,
or go in `.env`. Setup from a clone, starting each server by hand and running the tests are in
[docs/README.md](../docs/README.md#from-a-clone); how to contribute and make a release is in `CONTRIBUTING.md`.
