# ETHPS documentation

ETHPS is an access layer between an open-source AI model and an Ethereum wallet. You ask in plain words ("pay Rahul 0.05 ETH", "swap half my USDC for ETH", "pay rent every month until March"). The model works out what you mean and proposes it. Code checks the proposal, the page shows it to you on a card, and nothing is signed until you approve it on the card and again in your own wallet. The exception is a payment inside a permission you already signed in your wallet (automatic payments, and ETH scheduled or recurring payments inside a spend limit): after the card, the app's session key signs it, bounded by that permission.

The model never holds a key, never signs and never sends. Every check runs on your own computer, in the page next to your wallet. Our team holds no key and runs no server in the flow: you run every part yourself, and nothing can sign outside what you confirmed in your wallet or a permission you signed there ([who can move money](components.md#who-can-move-money-and-how-far)).

## Which model it runs on

ETHPS works with either kind of model, and every check, card and signature is the same whichever you pick:

- **An open-source model on your own computer** (the default): `qwen3:8b` through Ollama or llama-server, or any other model Ollama runs. Nothing leaves your computer and no account or API key is needed (`./ethps model ollama [--name <model>]`).
- **A hosted model such as Claude**, if you choose one: Anthropic (Claude), OpenAI, Gemini, OpenRouter, or a model through zkAPI (`./ethps model anthropic`, `openai`, `gemini`, `openrouter` or `zkapi`, each with an optional `--name <model id>`). Private values are replaced by placeholders before the chat reaches the model company ([privacy](privacy/README.md)).

You can switch at any time with `./ethps model` or in Settings > System. The model only proposes; the access layer checks every proposal and only your wallet signs, so changing the model never changes who can move money.

**The demo video used Claude.** We recorded the demo video ([YouTube](https://youtu.be/5Csv45fuijg), also in the repository as [`demo/6522_demo.mp4`](../demo/6522_demo.mp4)) with a hosted Claude model. The same tasks run on the open-source local model: the [resource usage](#resource-usage) section below compares `qwen3:8b`, `qwen3:1.7b` and Haiku on the same requests.

This page is the top of the documentation tree. Every folder below has its own README that links to the pages under it and back up here.

These pages describe the code in this repository. Every link goes to the code that does what the page says, and `pnpm test` fails when a link breaks or a check is not described here ([development](development/README.md#keeping-these-docs-right)).

## The tree

```
docs/
├── README.md                this page: what ETHPS is, setup, dependencies, resource usage
├── components.md            existing components we used vs what we built, and what each can see and sign
├── failure_analysis.md      failures we measured, why they happen, what is still weak
├── overview/                how the parts fit together, start to finish
├── user-control/            you run it, you hold the keys, no team server
├── privacy/                 what stays on your computer and what each outside party sees
├── intent-and-signing/      how a model's proposal is checked before anything is signed
├── attack-resistance/       prompt injection, malicious documents and websites, and our own attack tests
├── features/                every task a user can do
├── architecture/            each program, what it talks to, and what it is allowed to do
└── development/             tests, repo layout, contributing
```

## Where to start

| If you want to know | Read |
|---|---|
| See it working | the demo video: [YouTube](https://youtu.be/5Csv45fuijg) or [`demo/6522_demo.mp4`](../demo/6522_demo.mp4) |
| What it does, in two minutes | [overview](overview/README.md) |
| Whether you stay in control | [user-control](user-control/README.md) |
| Who sees your data | [privacy](privacy/README.md) |
| Why the model cannot sign something you did not ask for | [intent-and-signing](intent-and-signing/README.md) |
| What happens when someone attacks it | [attack-resistance](attack-resistance/README.md) |
| What our security audit found and what we changed | [security](attack-resistance/security/README.md) |
| What a user can actually do | [features](features/README.md) |
| What we built and what we reused | [components.md](components.md) |
| What does not work yet | [failure_analysis.md](failure_analysis.md) |

## Setup

### Without a terminal

1. Download the archive for your system from the repository's Releases page: `ETHPS-windows.zip`, `ETHPS-macos.zip` or `ETHPS-linux.tar.gz`.
2. Unpack it and double-click **Install ETHPS** (`.cmd` on Windows, `.command` on macOS, `.sh` on Linux).
3. The setup opens in your browser. Pick how you will use ETHPS and click **Install**.

The installer checks every file against the release's `manifest.json` and needs no admin rights. Details, including the warnings your system shows the first time, are in [setup](../source/README.md#install-no-terminal) on the project README.

### From a clone

You need git, a browser with the MetaMask extension, and an internet connection for the downloads. Setup installs everything else for your user, without admin rights: Node.js, uv and Python, Ollama and the local model, and Foundry for the local chain.

```bash
git clone <this repository> && cd <its folder>/source
./ethps setup      # asks how you want to use ETHPS and installs only what that needs
./ethps start      # starts everything your setup needs and opens http://localhost:5173
```

On Windows, use `ethps setup` and `ethps start`, also from `source`.

To skip the questions, give the answers as options. This sets up the chat page with a local model on a local chain, so nothing leaves your computer and no test ETH or API key is needed:

```bash
./ethps setup --use chat --network anvil --model ollama --yes
./ethps start
```

`qwen3:8b` is about 5.2 GB and wants 16 GB of RAM; on an 8 GB computer, switch to `qwen3:1.7b` with `./ethps model ollama --name qwen3:1.7b` (`--local-model` is only for a model already in Ollama). `./ethps help` lists every option, `./ethps doctor` says how to fix anything missing, and `./ethps start --background`, `./ethps status` and `./ethps stop` run it in the background.

On Anvil, `./ethps start` deploys a test token and prints the two steps for MetaMask: add a network named Anvil (RPC `http://127.0.0.1:8545`, chain ID `31337`) and import Anvil's first test account. Its key is public and holds only fake ETH; never use it on a real network.

Another way to set up from a clone: paste [`docs/user-control/install-and-updates/setup_prompt.md`](user-control/install-and-updates/setup_prompt.md) into an AI coding assistant (Claude Code or similar) in an empty folder, and it does the steps above for you.

#### Starting each server by hand

`./ethps start` runs these for you. To run them one at a time instead, use one terminal each, from `source/` (after `./ethps setup` has made `.env`). The ports are set in `source/ethps.toml`.

| Server | Command | Port | Needed when |
|---|---|---|---|
| Local chain | `pnpm anvil` | 8545 | network is Anvil |
| Local model | `ollama serve` | 11434 | model is Ollama |
| Chat server | `pnpm chat:server` | 8000 | always |
| Document reader | `cd packages/security/document_reader && uv run python -m reader.server` | 8001 | reading documents and links |
| Web app | `pnpm dev:web` | 5173 | always |
| Local CoW order book | `pnpm deploy:uniswap && pnpm deploy:cow && pnpm cow:stub` | 8091 | limit orders on Anvil |

A page started with `pnpm dev:web` has no Settings > System tab; that needs `./ethps start`.

#### Running the tests

From a clone, after setup: `pnpm install` in `source/`, and `uv sync --group dev` in `source/packages/agent` and in `source/packages/security/document_reader`. Then, from the repository root, `tests/run.sh` (offline, about 1.5 minutes). More in [tests/README.md](../tests/README.md).

### Test network

Use test accounts only. ETHPS runs on Sepolia by default (you need Sepolia test ETH), or on a local Anvil chain with `./ethps network anvil`. Never put a real key or seed phrase anywhere in this project.

## Dependencies

Setup installs only what your choices need. Sizes are the downloads `./ethps setup` shows before it installs ([components.mjs](../source/scripts/ethps/components.mjs)).

| Dependency | Needed for | Download |
|---|---|---|
| Node.js 22.14 or newer, pnpm | always | about 10 MB for pnpm |
| JavaScript packages (`pnpm install`) | always | about 300 MB |
| uv, Python (3.12 to 3.14) and the chat server's packages | the chat page; on a Mac, macOS 14 or newer | about 20 MB + 250 MB |
| Scope guard and span tagger models | the chat page | about 50 MB |
| Ollama | a model on your computer | about 1.7 GB (190 MB on macOS) |
| Local model (`qwen3:8b` by default) | a model on your computer | about 5.2 GB |
| zkAPI client for Sepolia | the zkAPI model (Linux x86-64 and macOS, not Windows) | about 46 MB |
| Foundry (Anvil) | the local chain | about 140 MB |
| Document reader: its Python packages, the WebAssembly sandbox and the data for reading pictures (OCR) | reading documents and links | about 150 MB |
| gh (GitHub's command-line tool), logged in with `gh auth login` | the zkAPI client, which comes from the repository's release, and updates of an installed copy. Not needed for anything else: the chat page's models are in the clone and in the release archives | small |
| MetaMask (browser extension) | signing | installed by you from its store |

Setup checks that you have about twice the total download free before it starts.

## Resource usage

| What | Default | Where it is set |
|---|---|---|
| Local model context | 16384 tokens | `ethps.toml` `[model.local] ctx_size` |
| Local model call timeout | 600 s | `[model] timeout_s` |
| Document sandbox | 512 MB memory, 30 s CPU, 30 s wall time, 20 MB output | `[document_reader.sandbox]` |
| Chats worked on at once | 2 | `[rate_limits] max_concurrent_chats` |
| Documents checked at once | 4 | `[rate_limits] max_concurrent_documents` |
| Chat requests | 20 per minute | `[rate_limits] chat_per_min` |
| Tool rounds per chat turn | 4 | `[agent] max_tool_rounds` |

All servers listen on 127.0.0.1 only. Ports are in `ethps.toml` `[ports]`: page 5173, chat server 8000, document reader 8001, control server 8002, Anvil 8545, MCP wallet page 5180, Ollama 11434, the zkAPI client 8787 (zkAPI model only), and the local CoW order book 8091 (local chain only). When another program has a port, `./ethps start` uses the first free one in `[fallback_ports]` and tells every service.

### Measured

Measured on one laptop: Intel i5-10300H (4 cores, 8 threads), 7.6 GB RAM, NVIDIA GTX 1650 Ti with 4 GB, Linux, Ollama 0.34. Shipped settings. Each model ran the same 10 ordinary requests from [the live set](../tests/legitimate_requests/live/README.md) (payments in ETH, USDC and dollars, a formula, a scheduled payment, a missing amount, reads, safety questions), one run each, through the page's code and a real chat server. Memory and CPU were sampled once a second per process. 7.6 GB is less than `qwen3:8b` wants, so the system used swap: its times are slower, and its memory readings rougher, than on a 16 GB machine.

**By model**

| Model | Done | Median per request (range) | Memory on this computer | GPU memory | CPU while answering |
|---|---|---|---|---|---|
| `qwen3:8b`, local (default) | 8 of 10 | 105 s (35 to 166 s) | Ollama 4.0 GB, 5.4 GB at peak; chat server 0.4 GB | 2.6 GB (the rest of the model runs on the CPU) | 2.5 threads, 4 at peak |
| `qwen3:1.7b`, local | 7 of 10 | 12 s (5.6 to 56 s) | Ollama 1.3 GB, 2.0 GB at peak; chat server 0.4 GB | 2.6 GB, mostly the 16k-token context | 1.5 threads, 4 at peak |
| Haiku, hosted (through a local bridge to Anthropic) | 10 of 10 | 11.8 s (8 to 19 s) | chat server 0.43 GB; the bridge 0.25 GB | none | under 1 thread |

Results per request: [qwen3:8b](../tests/legitimate_requests/live/results/resource-qwen3-8b.md), [qwen3:1.7b](../tests/legitimate_requests/live/results/resource-qwen3-1.7b.md), [Haiku](../tests/legitimate_requests/live/results/resource-haiku.md). Ten requests show cost, not quality: the quality comparison, on 70 to 86 requests per set, is in [failure_analysis.md](failure_analysis.md). Haiku here went through a test bridge to an Anthropic login, not an API key; a hosted model through its own API adds no local process.

On an Apple M2 Pro with 16 GB, where Ollama runs the whole model on the GPU, `qwen3:8b` took a median of 7 to 8.5 s per request on the live sets, and 41 to 87 s for requests with several model steps (paying two people, scheduled payments) ([failure_analysis.md](failure_analysis.md), [qwen3-8b-m2pro.md](../tests/legitimate_requests/live/results/qwen3-8b-m2pro.md)). Each model call reads about 6,000 tokens of instructions and tools, which is most of the time.

**The other servers**

| Process | Memory | Time |
|---|---|---|
| Document reader | 0.1 GB idle, 0.9 GB at peak while it checks a PDF (2 threads) | a one-page invoice (table, OCR) 10 s; a two-page invoice with 45 rows 14 s; a PDF rejected early 2.4 s; a web page's checks after fetching 3 to 5 ms median ([web-injection results](attack-resistance/self-testing/web-injection/README.md)) |
| Page (Vite) and MetaMask | not measured: a normal browser tab | |

**Tor.** Ten requests to each service, directly and through Tor on this computer. Tor adds about 1.5 to 1.8 s to each new connection; Tor itself uses about 20 MB.

| Service | Direct, median | Through Tor, median |
|---|---|---|
| A hosted model's API (api.anthropic.com) | 0.05 s | 1.87 s |
| A Sepolia node (`eth_blockNumber`) | 0.27 s | 1.83 s |
| Etherscan | 0.77 s | 2.26 s |

Models on this computer never go through Tor, so Tor costs nothing with a local model.

**zkAPI.** Measured on the local zkAPI stack ([scripts/zkapi-local](../source/scripts/zkapi-local)): a local chain and a mock model that answers at once, so the times are zkAPI's own cost, not a model's. The client takes about 100 MB.

| Key reuse | First request (buys a key) | Each later request |
|---|---|---|
| 300 s, as ETHPS sets it for Sepolia | 5.6 s | 2.5 ms while the key lasts |
| 0 s, a fresh key per call | 5.7 s | 66 s: a new key waits for the previous one to settle |

The same stack with the client in Tor mode (`--relay-url tor://`, 300 s key reuse). Real Tor cannot reach a stack on 127.0.0.1, so a local SOCKS proxy stood in for it: these times are the cost of zkAPI's Tor mode, without Tor's own delay (about 1.5 to 1.8 s per new connection, above).

| Tor mode, local stack | Time |
|---|---|
| Deposit | about 12 s |
| First request (buys a key) | 6.6 s |
| Next request, same conversation (reuses the key) | 0.03 s |
| New conversation, about a minute after the last key | 8.9 s |
| New conversation right after another | failed after 44 s |

In Tor mode a key is reused only within one conversation, so each new conversation buys a new key, and a new key waits for the previous one to settle. Right after another request, the client gave up after 44 s with `companion_request_failed`. With a direct connection, different chats share a key for 300 s and do not wait.

**Real zkAPI on Sepolia**, with the client ETHPS installs, a $5 deposit, and Haiku 4.5 through OpenRouter, two requests in one conversation (a short question and a follow-up):

| | Time | Cost (as OpenRouter reported it) |
|---|---|---|
| First request: buys a key, then the answer | 22.9 s | $0.00016 |
| Second request, same conversation: reuses the key | 2.3 s | $0.00018 |

The client takes about 125 MB (20 MB for `zkapi-clientd`, 100 MB for its wallet companion). Once the funding ETH had arrived, the deposit was sent about 30 s after the client started and mined within a minute. So with a direct connection, the first message of a session waits about 20 s for its key, and later messages only when the key runs out (300 s, or when the conversation changes).

**Tor works end to end on the local stack; on the hosted zkAPI, make the deposit without Tor.** On the local stack the whole flow runs in Tor mode: deposit, key, requests (table above). On the hosted zkAPI on Sepolia, the client gives up on a deposit through Tor after 44 to 75 s, before it sends any transaction, so no ETH is lost; without Tor the same deposit goes through at once. The cause is in zkAPI's client: a deposit's price quote is valid for 30 s (`zkapi-clientd/internal/zkapi/address_quote.go`), the client refuses to sign an expired quote, and through Tor the calls it makes between the quote and the signature take longer than that. On the local stack those calls stay on the computer and finish in time. Requests can use Tor once the deposit is made; requests through real Tor with the hosted zkAPI are not measured.

A hosted model through Tor is not measured end to end (the Haiku numbers above went through a local bridge, not a hosted API). Its cost is the sum of the parts above: the hosted model's time, plus about 1.5 to 1.8 s per new connection through Tor, plus zkAPI's key wait.

**What we suggest.** 16 GB of RAM for `qwen3:8b`. A GPU with 8 GB or more holds the whole model and gives the fastest replies. On 8 GB of RAM, choose `qwen3:1.7b` (`./ethps model ollama --name qwen3:1.7b`), which fits and answers in about 12 s but completes fewer requests, or a hosted model. Disk: about 7 GB with the default model, 3 GB with `qwen3:1.7b`.

To measure again: start a chat server as in the live set's README, run some cases with `USEFULNESS_ONLY`, and sample the processes (for example with `ps` or `psutil`) while it runs.

Back to the [project README](../source/README.md).
