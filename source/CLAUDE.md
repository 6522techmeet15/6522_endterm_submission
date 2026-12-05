# Starting the servers

First time only: `./ethps setup` (Windows: `ethps setup`). It saves your choices and creates `.env`.

All at once: `./ethps start` (Windows: `ethps start`). It starts what your setup needs, reuses an ETHPS
service already running on its port, opens the page (http://localhost:5173) and stops everything it
started on Ctrl+C. When another program has a port, it uses the first free one in `ethps.toml`
`[fallback_ports]` and tells every service. `./ethps start --background` does the same and returns once
everything answers; `./ethps status` shows what runs and `./ethps stop` stops it, from any terminal. Only
start/stop events are saved (`.ethps-local/ethps.log`); the services' own output is never written to a file,
with one opt-in exception: with `app.debug` (`ETHPS_DEBUG=1`) the chat server also writes its own log lines
(no user text, values, keys or answers) to `.ethps-local/chat-server.log`, so model calls can be read afterwards,
and both servers write a Tor log to `.ethps-local/tor/` (a Tor check at start, then whether each outgoing request
went through LLM_PROXY_URL or directly).
`./ethps model` and `./ethps network` show or change the model and network: they install only what the new
choice needs and restart a background instance.
In the page, Settings > System does the same without a terminal (status, model, network, updates of an installed copy, restart, stop). It
talks to a control server that `ethps start` runs on `ports.control` (8002), for the page it started only
(a token made per run, never saved; `scripts/ethps/control.mjs`). A page started with `pnpm dev:web` has no
System tab.

With the chat page, setup also makes an **ETHPS icon** (desktop and app menu; `./ethps shortcuts`, `--remove`).
Clicking it runs `./ethps open`: it opens the page, starting ETHPS in the background first, and reports
through desktop notifications. It runs the installed copy when there is one, and `install`/`update` re-point it.

One at a time, each in its own terminal. Every port is set in `ethps.toml` `[ports]`; the defaults are
shown. A server started this way uses only that port.

| Server | Command | Port | Needed when |
|---|---|---|---|
| Local chain | `pnpm anvil` | `ports.anvil` (8545) | `network.name = "anvil"` |
| Local model | `ollama serve` | `ports.ollama` (11434) | `model.provider = "ollama"` |
| Chat server | `pnpm chat:server` | `ports.chat_server` (8000) | always |
| Document reader | `cd packages/security/document_reader && uv run python -m reader.server` | `ports.document_reader` (8001) | reading documents |
| Web app | `pnpm dev:web` | `ports.web` (5173) | always |
| Local CoW order book | `pnpm deploy:uniswap && pnpm deploy:cow && pnpm cow:stub` (`--auto-fill` fills orders) | `ports.cow_stub` (8091) | limit orders on `network.name = "anvil"` |

Claude Code, Codex and Claude Desktop do not run the MCP server from this folder: `./ethps setup` and
`./ethps install` copy the version to a read-only folder (`~/.local/share/ethps/app/<version>/`) and
register that, so an assistant working here cannot change the code that checks it. Settings stay
here. After changing code, run `./ethps install` for the MCP server to use it. Never edit the installed
copy: it stops with a message naming any changed file, and `./ethps install` restores it.

The web app (`apps/web`, Vite + React + Tailwind) has its own folder layout and rules: read
`apps/web/README.md` before changing it.

Never read anything in `../docs/` (the documentation for judges and users, at the repo root) unless the user asks for it in
that conversation. It describes the code and can be out of date; the code is the source of truth.
