# Install and updates

[docs](../../README.md) > [user-control](../README.md) > install-and-updates

## Install without a terminal

1. Download `ETHPS-windows.zip`, `ETHPS-macos.zip` or `ETHPS-linux.tar.gz` from the repository's Releases page.
2. Unpack it and double-click **Install ETHPS**.
3. The setup opens in your browser ([setup-page.mjs](../../../source/scripts/ethps/setup-page.mjs)). It asks how you will use ETHPS (the chat page, Claude Code, Codex, Claude Desktop), which model and which network, and whether to hide your internet address with Tor ([tor](../../privacy/network/tor/README.md)), shows what that needs, and installs only that. The installers carry the chat page's models, so no GitHub login is needed.

It installs Node.js and uv for your user if missing, and Foundry or Ollama if you chose them, from their official downloads, without admin rights; each download is checked against its published checksum. The chat page needs macOS 14 or newer on a Mac, which setup checks before downloading anything. Every file is checked against the release's `manifest.json` (a sha256 per file). Setup checks free disk space first and shows each download's size before it starts.

From a clone, `./ethps setup` asks the same questions in the terminal. To have an AI coding assistant do the setup from a clone, paste it [setup_prompt.md](setup_prompt.md).

## A read-only installed copy

The code that checks the model should not be something an AI assistant can edit. Claude Code or Codex working in a clone could change a check by accident. So setup copies the code to a version folder outside the repository and makes the files read-only ([install.mjs](../../../source/scripts/ethps/install.mjs)):

```
~/.local/share/ethps/            (%LOCALAPPDATA%\ethps on Windows)
  app/<version>-<hash>/          the code, read-only, with the sha256 of every file
  current.json                   which version is in use, and the one before it
  claude-plugin/                 the plugin that starts this version's MCP server
  data/                          your settings and data
```

Claude Code, Codex and Claude Desktop are registered to run this copy. For Claude Code, setup also adds rules that stop its file tools from editing the installed code. If a file in the copy is changed anyway, it stops with a message naming the file, and `./ethps install` restores it.

## The ETHPS icon

With the chat page, setup makes a desktop and app-menu icon ([shortcuts.mjs](../../../source/scripts/ethps/shortcuts.mjs)). Clicking it starts ETHPS in the background if needed and opens the page.

## Updates

**Check for updates** in Settings > System, or `./ethps update`. It reads the latest release with `gh`, downloads the archive for your system and its manifest, checks every file, and installs it as a new version folder. Your data folder is kept, and so is the previous version for going back ([release.mjs](../../../source/scripts/ethps/release.mjs)). A clone updates with git.

## Changing the model or network later

`./ethps model` and `./ethps network`, or Settings > System in the page. They install only what the new choice needs. Settings > System talks to a control server that only the page `ethps start` started may use: it checks the Host and Origin headers and a token made for that run, never saved ([control.mjs](../../../source/scripts/ethps/control.mjs)).

## Uninstall

Settings > System > **Uninstall…** and **Uninstall ETHPS** in the unpacked folder open the same uninstall page; `./ethps uninstall` asks the same questions in a terminal. It removes the installed copy, the icon and ETHPS's entries in Claude Code, Codex and Claude Desktop, and asks about the rest one part at a time, keeping whatever you do not tick: your settings, contacts and chat history; each Ollama model on the computer; and Ollama, Foundry and Node.js if ETHPS installed them ([uninstall.mjs](../../../source/scripts/ethps/uninstall.mjs)).

Back to [user-control](../README.md).
