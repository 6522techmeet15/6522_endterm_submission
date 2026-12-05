# Chat through zkAPI (`model.provider = "zkapi"`)

zkAPI (Ethereum Foundation) lets the chat model be paid without an account that names the user. The
zkAPI client, `zkapi-clientd`, runs on this machine. It proves with a zero-knowledge proof that it holds
a paid, unspent note in a shared deposit pool, gets a short-lived OpenRouter key for it, and sends the
request to OpenRouter itself. ETHPS talks to the client like any OpenAI-compatible server.

```
page ─▶ chat server
          └─▶ zkapi-clientd on 127.0.0.1:8787 ─▶ OpenRouter ─▶ the model company (e.g. Anthropic)
                 └─ proves payment, gets a short-lived key (zkAPI server sees the proof, not the prompt)
```

## The client ETHPS runs

On a computer `scripts/ethps/zkapi-bundle.json` has a build for (Linux x86-64; macOS, Apple Silicon and Intel,
once its bundles are built), choosing zkAPI in `./ethps setup` (or `./ethps model zkapi`) needs nothing else from the user:

1. **Setup** downloads the client bundle (zkapi-clientd, its wallet companion and Sepolia's proving setup, about
   23 MB packed) from this repository's release named in `scripts/ethps/zkapi-bundle.json`, with `gh`, checks
   every file against the hashes there and unpacks it into `<ETHPS home>/zkapi/<tag>/`. It asks for zkAPI's
   shared Sepolia access password (the setup page has a field, required there since the client cannot start
   without it; a terminal prompts with input hidden and may leave it for later). Settings > zkAPI asks for it
   too.
2. **`./ethps start`** runs the client as the service `zkapi-client` on `ports.zkapi_client` (8787) once the
   bundle is installed and the password saved (`scripts/ethps/zkapi-client.mjs`), and points the chat server at
   it (`ZKAPI_BASE_URL`), whatever `[model.zkapi] base_url` says. On its first start it makes the client's
   profile (`.ethps-local/zkapi-client/profile/`: its wallet and local credentials) without a terminal: key
   reuse 300 (the client's maximum; a profile made with 60 is updated at the next start), web search off, a $5
   deposit, direct connection (no Tor). Making and proving a new key takes 25–40 s on Sepolia: with 60
   nearly every first message after a pause waited for one. On a direct connection the IP address already links
   every request, so the longer window links nothing new (table below); a key is settled, and a withdrawal can
   be quoted, only once the window ends. The chat says why a reply waits after 8 s.
3. **Settings > zkAPI** shows the client's state: the password form, then the funding address (with a QR code)
   and the amount to send while the deposit waits (the client's own quote of the deposit and its network fee,
   `GET /admin/funding/quote`), then the deposit's balance. `serve` opens the deposit by itself once enough
   Sepolia ETH arrives, and its confirmation takes a few minutes. Sepolia test ETH only. The note under the chat
   box says the same (password missing, no deposit, ETH short, waiting for confirmation), from the control
   server's `GET /zkapi`.

The password stays in `.ethps-local/zkapi-client/sepolia-password` (mode 600) and reaches the client through
`OA_ZKAPI_TESTNET_PASSWORD_FILE`, never a command line. The client's lines go to `ethps start`'s terminal
(QR rows left out); with `app.debug` also to `.ethps-local/zkapi-client/serve.log`, which the matching
described below can use. The client's `serve` stops when a read from Sepolia's public RPC fails (its fee
readings disagree now and then) while it waits for a deposit; the service starts it again, waiting up to a
minute, unless Sepolia refused the password.

On other computers (Windows: the client uses Unix-only calls) there is no build: run a client yourself and set
`base_url` to it, as below.

A new client version: `scripts/zkapi-local/bundle.sh` builds the bundles at the commit `setup.sh` pins and writes
their hashes into `zkapi-bundle.json`: linux-x64 on Linux (Docker), darwin-arm64 and darwin-x64 on a Mac (the
companion links Apple's frameworks, so only a Mac can build it; `.github/workflows/zkapi-client-bundle.yml` runs it
on a GitHub macOS runner). Attach them to a release of this repository (private) under the `tag` there. `ETHPS_ZKAPI_BUNDLE=/path/to/bundle.tar.gz` installs a local file instead of the release.

## What each party sees

| Party | Sees | Does not see |
|---|---|---|
| OpenRouter, the model company | prompts, a short-lived key, the client's IP address unless it uses Tor | which deposit or wallet paid |
| zkAPI server | a valid proof and a key request, the client's IP address unless it uses Tor | prompts, replies, which deposit |
| Anyone reading the chain | the deposit transaction and the wallet that sent it | which requests it paid for |

The proof gives payment privacy only: prompts reach the model company as written. IP privacy comes from
Tor; unlinkability between conversations from a new key per conversation, which only helps when the IP
address is hidden (see [Key reuse and Tor](#key-reuse-and-tor-298)).

## Settings (ETHPS)

```toml
[model]
provider = "zkapi"
model = "anthropic/claude-haiku-4.5"   # an OpenRouter id

[model.zkapi]
base_url = "http://127.0.0.1:8787/v1"  # where zkapi-clientd serves
fallback = "none"                     # the default; or "local"
```

`fallback = "none"` (the default): when the client cannot be reached or fails (not running,
out of funds, its route broken), the chat shows the error at once.

`fallback = "local"`: the request is answered by the local model in `[model.local]` and the chat says so
after the answer. That model can take a minute or more on a laptop without a GPU, and may not prepare
every payment. Nothing leaves the machine on that path. Choose it only when a slow answer is better than
none.

The client's address is `127.0.0.1`, but the data goes to OpenRouter: ETHPS marks it hosted
(`HttpModelProvider(gateway=...)`), so the page's notes and every local-only check treat it as leaving
the machine. `LLM_PROXY_URL` does not cover the client's own connections: Tor for those is set in the
client.

A client on another machine (`base_url` not `127.0.0.1`, `localhost` or `::1`) is reached through
`LLM_PROXY_URL` like any hosted model: the chat requests and the `/models` check below. When the proxy
cannot be used nothing is sent, unless the user lets that one message go directly. `/health` then
reports `model_route: "zkapi_proxy"` (or `"direct"` without a proxy). `./ethps start`, Settings > System and `./ethps zkapi
status` do not ask such a client themselves while `LLM_PROXY_URL` is set (they cannot use the proxy);
the chat page shows the chat server's check.

ETHPS cannot tell what listens at `base_url`. It sends every request there with a placeholder key
(`Bearer zkapi`) and trusts that zkapi-clientd pays for it. Any OpenAI-compatible server at that address
would work the same way, including one that pays with an ordinary OpenRouter account, so "paid through
zkAPI" depends on how the machine is set up. Check it with the tests below.

What ETHPS can tell is whether something there answers like an OpenAI-compatible server: `GET
{base_url}/models` must return JSON with a `data` list. Connection refused, a web page (another program,
such as a Docker container, on the port) or any other status counts as not usable. The client builds that list from
zkAPI's catalog, fetched over the internet on every call, so it often takes over the check's 2 s while the client
runs: a check that times out after the client took the connection keeps that address's last complete answer. The
note under the chat box for the client ETHPS runs uses the client's own `/healthz` (through the control server)
instead, which answers at once. Three places say so
instead of leaving the chat to look hung:

- `./ethps start` prints a warning after the services are up.
- Settings > System shows a "The zkAPI client is not usable" notice.
- The chat page shows the same warning under the chat box, and checks again every 10 s while it is open.
  `/health` carries it as `"zkapi": {"client": "ok" | "unreachable" | "wrong" | "private_connection", "fallback": "local" | "none"}`
  (`"private_connection"`: a client on another machine, and `LLM_PROXY_URL` does not answer; the page then
  shows its private-connection note instead of the zkAPI one).

The check says nothing about whether the client has funds or can pay.

A client that is up can still fail a request. The client answers `502 model_policy_unavailable` when it could not
load zkAPI's model policy, a short outage on zkAPI's side, before it buys a key or asks the model: the chat server
tries again after 3 s and 10 s, then says zkAPI's service is briefly unavailable. A local stack that has run
for hours can answer `502`
(`native ETH billing quote is invalid, stale, or disagrees with the finalized oracle`): the oracle quote
went stale. With `fallback = "local"` the chat then answers slowly from the local model and says so after
the answer; restart the stack.

## Showing that a request went through the client

With `app.debug = true` (`ETHPS_DEBUG=1`) the chat server logs one line per model call, and also writes
its log to `.ethps-local/chat-server.log` in the data folder (UTC times, about 2 MB at most, gitignored;
the first line it prints says where). The lines hold no prompt, reply, key or value. `#N` is the chat
server's request number, the same as in its `#N /chat -> ...` line:

```
2026-11-24 08:26:49.138Z INFO    agent_core.providers.http_model #1 model call: the zkAPI client at 127.0.0.1:8797 (gateway to a hosted model: the zkAPI client), status 200, 14849ms
2026-11-24 08:26:49.142Z INFO    server            #1 /chat -> wallet_assistant_private: 200 final_response, 1 model call(s), 14854ms
```

and in the client's `serve.log`, the same call (run on the local test stack, 24 Nov 2026):

```
zkapi-clientd 2026/11/24 08:26:34 request started method=POST route=/v1/chat/completions request=7
zkapi-clientd 2026/11/24 08:26:49 request finished method=POST route=/v1/chat/completions status=200 duration=14.783s request=7
```

Both logs use UTC. Match a call by its finish time and duration (14849 ms against 14.783 s here), and
check that the client's request count rose by one for each `model call` line. A failed call and a
local fallback look like this:

```
#3 model call: the zkAPI client at 127.0.0.1:8787 (gateway to a hosted model: the zkAPI client), failed (ConnectError), 3ms
#3 model call: fallback=local, the local model answers for the main model
```

The terminal shows the same lines.

`ref` is the request id the client names in its response header (`x-request-id`), when it sends one. The
line shows what ETHPS did; to show that the client paid, match it by time and duration with the client's
own log (`.ethps-local/zkapi/serve.log`: `request=N`, `key_ref`, `POST /v1/chat/completions status=…`) until the
client sends a reference we can match exactly. Which header that is must be read from a real client's
response; `x-zkapi-request-id` and `x-zkapi-key-ref` in `http_model.py` are guesses.

## Starting the client again

The local zkAPI stack (`./ethps zkapi up`) starts plain background processes. They are gone after a
reboot or `./ethps zkapi down`, and until `up` runs again a message is an error (or, with `fallback = "local"`,
a slow local answer). `./ethps zkapi status` shows whether the client answers. Two values there differ
from the defaults here:

- its port is 8797, the default `base_url` is 8787: set `[model.zkapi] base_url = "http://127.0.0.1:8797/v1"`
  in `ethps.local.toml` (a different program may well own 8787) and restart ETHPS;
- its model id is `local/mock-model`: set `model.model` to it. Any other id gives `model_not_found`.

## Client settings to use (zkapi-clientd)

Read from the zkAPI repository on 2026-11-21 (`zkapi-clientd/README.md`, `docs/CONFIGURATION.md`).
Check them against the version you build.

- `config --network sepolia`: the local stack (scripts/zkapi-local) is chain 11155111 on Anvil, so this is the
  right setting there. Never mainnet funds, and never a server we do not run: the test rules allow only a
  local environment.
- `config --key-reuse-window-seconds 60`, on a direct connection and with `--relay-url tor://...`. If the
  client's traffic is anonymized some other way (system-wide Tor, torsocks, a VPN), use `--relay-url tor://...`
  instead, or `0`. See [Key reuse and Tor](#key-reuse-and-tor-298).
- `config --web-search=false`: web search is on by default and adds a paid plugin to every request.
- Tor for the client's own traffic (to the zkAPI server and to OpenRouter): `config --relay-url tor://...`.
  Only this route tells the client its IP address is hidden, so that it keeps a key within one conversation.
  With Tor, run three clients: [One client per kind of call](#one-client-per-kind-of-call-with-tor-298).
- Fund the deposit from a fresh address with no link to your main wallet, not right before chatting.

### Key reuse and Tor

A key is paid for after it is retired: the zkAPI server charges what it used. So a deposit holds one key at
a time, and a new key waits until the previous one has settled. One message makes several model calls (the
answer, a call per tool round, and the intent judge for a payment).

| Client route | Reuse window | Why |
|---|---|---|
| Direct, the IP address visible (no `--relay-url`), as on the local stack | `60` | Every request carries this machine's IP address, which already links them all: a fresh key hides nothing. Every call within the window shares its key, the judge's included, and so do requests from different chats, the same linking the IP address already gives. The window is fixed, not per message: a message that crosses its end waits for a new key partway through (23–25 s on the local stack), and a judge call caught there can pass ETHPS's 30 s. |
| Tor through the client (`--relay-url tor://...`) | `60`, and three clients (below) | Tor hides the IP address, so the key is what could link requests. In this mode the client keeps a key only for a request that continues the previous one's messages (`zkapi-clientd/internal/zkapi/conversation.go`), which OpenRouter can already link by their content: 60 adds no linking. A new conversation also gets a new Tor circuit. Through one client, ETHPS's routing call, its answer and the intent judge each start differently, so each buys a key and waits for the last one to settle, and the judge passes ETHPS's 30 s. With `0` every call waits like that (143 s a message, below). |
| Anonymized another way, without `--relay-url tor://` (system-wide Tor, torsocks, a VPN) | use `--relay-url tor://...`, or `0` | The client cannot tell that its IP address is hidden, so with `60` it shares one key across chats for the whole window, and the key links what the route hides. |

Measured on the local stack (2026-11-30, the client sent straight a first call, a follow-up continuing its
messages and a judge call, as ETHPS does for a payment):

| Reuse window | One message | Notes |
|---|---|---|
| `0` | 143 s (8 s, 68 s, 67 s) | every call after the first waits for the last key to settle |
| `60` | 2–4 s while the key lasts; 23–25 s for the first message after it ran out | 27 of 27 calls answered; one new key a minute |

Through ETHPS with reuse 60 (`/chat` with a payment, `/judge`, a question; a real model behind the stack),
three rounds passed in 18–43 s with the judge answering in 2–4 s. A failed call ends the shared key at once
(`response_complete=false`), so the next call waits 30–48 s for a new one, and a judge call caught there runs
past ETHPS's 30 s and fails. The model's own rate limit (429) caused that in the later rounds.

### One client per kind of call, with Tor

A deposit holds one key at a time, so ETHPS can use more than one client, each with its own deposit:

```toml
[model.zkapi]
base_url = "http://127.0.0.1:8797/v1"        # the answer and its tool rounds
route_base_url = "http://127.0.0.1:8798/v1"  # the routing call that picks skills, once per message
judge_base_url = "http://127.0.0.1:8799/v1"  # the intent judge, once per payment check
```

Every model call says which kind it is (`GenerateParams.lane`) and goes to that client
(`providers/lanes.py`); an empty setting sends that kind to `base_url`'s client. Each client then sees only
calls that belong together: the answer client the answer and its tool rounds, which continue one another,
and the next message of the chat, which continues it again. Nothing about the messages changes, and the
judge still reads only the user's own words. An off-topic message makes no model call at all: the user gets
a fixed line.

- **All on this computer, or all elsewhere.** The route note under the chat box and `LLM_PROXY_URL` follow
  `base_url`, so a `route_base_url` or `judge_base_url` on this computer while `base_url` is elsewhere (or the
  other way round) is refused at start: the note would understate where those calls go from.
- **One client, however it is written.** Addresses are compared without a trailing `/` or `/v1` and with
  `localhost`, `127.0.0.1` and `::1` as one host; the path counts, so a gateway that routes by path gives two
  clients. Each client is asked at `{address}/v1`.
- **Checked everywhere.** Picking a zkAPI model, `/health`, `./ethps start`, setup and `./ethps zkapi status`
  ask every client (`scripts/ethps/zkapi.mjs`), never one on another machine directly while `LLM_PROXY_URL` is
  set. `/health` reports the worst status and which client (`zkapi.lane`, `zkapi.clients`; the addresses
  only in debug mode), and the note under the chat box and errors name that client's setting.

Each client needs its own profile (`--config-dir`), deposit, `--listen` port and wallet-companion port
(`zkapi.client_url` in its `config.json`; the default 8790 would be shared). `scripts/zkapi-local/up.sh` with
`ZKAPI_CLIENTS=3` sets that up on the local stack, and `ZKAPI_RELAY_URL=tor://...` puts every client in Tor
mode.

Measured through ETHPS on the local stack in Tor mode (2026-11-30; a SOCKS stand-in for Tor; the stack's
canned answers; per round a payment `/chat` and its `/judge`):

| Setup | `/chat` | `/judge` |
|---|---|---|
| One client | 37–51 s, one 502 after 44 s | timed out at ETHPS's 30 s |
| Three clients, messages about 30 s apart | 23–30 s | 6 s, never timed out |
| Three clients, messages over a minute apart | 12 s (routing 6 s, answer 6 s) | 6 s |
| Three clients, the next message at once | the answer client reuses its key | |

A new key takes about 6 s. A key on the local stack lasts about 30 s, and the next key waits until the last
one settles, about a minute after it was bought: so a message sent 30 to 60 s after the last waits for that.
How long keys last on the real server is not measured.

Ticket billing (`--billing-mode ticket`) would end the wait with Tor: a ticket is paid when bought, so a new
key never waits for the last one, and every call still gets its own key. It costs a fixed price per call
(0.14 USD in zkAPI's example catalog), is not in a released client yet (zkAPI 0.2.0, after
clientd-v0.1.6), and it is not known whether the Sepolia server sells tickets.

## The local stack

`scripts/zkapi-local/` runs the real client against a full zkAPI stack on Anvil with test keys:
`./ethps zkapi setup` once, then `./ethps zkapi up` (README there). Nothing needs the zkAPI team, a password
or a faucet, and nothing reaches a server we do not run.

Not done yet:

1. Tool calls and JSON-schema replies through the client. A chat did reach the upstream with all 28 tool
   definitions (the stack's `/local/stats` shows `tools: 28`), but a reply that calls a tool, and a JSON-schema
   reply, are unchecked.

## How it is tested

**ETHPS's side, with a fake client** (runs with the other agent tests):

- `tests/agent/test_zkapi.py`: settings, the hosted marking, and the fallback, with fake providers.
- `tests/agent/test_zkapi_paid.py`: the real chat server as its own process, with a fake paid client
  that keeps a balance, charges every request, gives each a fresh key and answers 402 when the balance
  runs out. It checks that every answer was charged, that ETHPS sends only the placeholder key (a
  canary `OPENROUTER_API_KEY` reaches nothing), that the server makes no hosted connection of its own,
  that the chat agent's tools reach the client, and that an empty balance or a stopped client gives an
  error (`fallback = "none"`) or a local answer marked `fallback: "local"`, never an unmarked one.

This shows ETHPS sends every hosted call to the client and holds no key that could pay. It does not
show that the client pays.

**The real client, on the local stack** (by hand, after `./ethps zkapi up`; it proves the client path
works, not a real payment):

1. Set `fallback = "none"` for the test. With `"local"`, a client that is down or out of funds is
   answered by the local model, and the page's note is the only sign.
2. Leave `OPENROUTER_API_KEY` unset in `.env`, so nothing else could pay.
3. `GET /health` shows `model_route: "zkapi"`.
4. Read the client's balance, send N chat messages without private values (e.g. "what is gas?"), wait
   past the key reuse window and the key's settlement (or restart the client), and read it again: a key is
   charged only once it has settled. It should drop by what OpenRouter charges for those calls. On chain
   there is only the deposit, nothing per request.
5. The client's log (`request key selected ... source=`) shows at most one new key per 60 s window with
   reuse 60, shared by every call in it, across messages and chats; a new key per call with reuse 0
   (`ZKAPI_KEY_REUSE_WINDOW_S=0 ./ethps zkapi up`).
6. `ss -tnp` while chatting: the chat server connects only to the client's address (`127.0.0.1:8797` on the
   local stack); only the client and the stack's mock connect out.
7. Negative: a spent note, then the client stopped. After spending the note, restart the client (or wait
   past the key reuse window), so that a key bought before cannot answer. Each must give the chat error.
   If an answer still arrives, something else is paying.
8. Tool calls and JSON-schema replies through the client (item 4 above).
