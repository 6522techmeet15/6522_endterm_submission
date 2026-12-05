# A local zkAPI stack for testing the `zkapi` model route

ETHPS's `model.provider = "zkapi"` talks to a zkAPI client (`zkapi-clientd`) on this machine
(`packages/agent/agent_core/providers/zkapi.md`). The tests in `tests/agent` use a fake client. This folder
runs the real client against a complete zkAPI stack on a **local chain with test keys**, so a chat can be
paid and traced end to end without touching anyone else's server.

```
./ethps zkapi setup     once: fetch the sources at pinned versions, build the image, compile
./ethps zkapi up        start the chain, the stack, a funded test wallet and the client
./ethps zkapi status    what runs, and whether the client answers like a model server
./ethps zkapi down      stop it
```

(`./ethps zkapi <x>` runs `scripts/zkapi-local/<x>.sh`; use the scripts directly if you prefer.)

Each client reuses a key for 60 s. `ZKAPI_KEY_REUSE_WINDOW_S=0 ./ethps zkapi up` gives them a fresh key per call
instead, to reproduce that setting (`packages/agent/agent_core/providers/zkapi.md`, Key reuse and Tor).

Then point ETHPS at it in `ethps.local.toml` and restart ETHPS:

```toml
[model]
provider = "zkapi"
model = "local/mock-model"            # any other id gives model_not_found

[model.zkapi]
base_url = "http://127.0.0.1:8797/v1" # the default (8787) is not where this client listens
```

## What this is not
- **Not the real zkAPI service.** Nothing here reaches the Sepolia deployment or any server we do not run.
  The chain is Anvil, the OpenRouter and OA-org servers are mocks, and the deposit is test ETH set with
  `anvil_setBalance`. It shows that the client path works (proof, short-lived key, inference), not a real payment.
- **Not offline by default.** With `openrouter.env.example` copied to `$ZKAPI_HOME/.openrouter.env`, the mock
  forwards chats to OpenRouter (the one outside service the test rules allow, for test prompts, with a free
  model and a throwaway key). Without it the mock answers by itself.
- **Not committed to our repository in full.** Only our scripts and two small patches are here. The zkAPI and
  `oa-clientd` sources are downloaded at pinned commits and patched by `setup.sh`.

## Where things are
| What | Where |
|---|---|
| Scripts, Dockerfile, patches, this README | `scripts/zkapi-local/` (committed) |
| Sources, build output, caches (about 5 GB), the client's wallet, logs, `.openrouter.env` | `$ZKAPI_HOME`, default `.ethps-local/zkapi/` (gitignored) |
| The client's own log (UTC) | `$ZKAPI_HOME/serve.log` |
| Every key and charge | the "Provider stats" URL `up.sh` prints (`/local/stats`; the port changes on each start) |
| ETHPS's own log | `ETHPS_DEBUG=1` writes `.ethps-local/chat-server.log` (UTC) |

`up.sh` starts a fresh chain every time, with a new wallet and a new test balance. A stack that has run for
hours answers `502` ("billing quote is invalid, stale, or disagrees with the finalized oracle"): run
`./ethps zkapi up` again.

Tor and three clients: `ZKAPI_CLIENTS=3 ./up.sh` also starts a client for routing calls (8798) and one
for the intent judge (8799), each with its own profile, deposit, companion port and `serve-route.log` /
`serve-judge.log`; `ZKAPI_RELAY_URL=tor://127.0.0.1:9150 ./up.sh` runs every client in Tor mode. Real Tor
cannot reach this loopback stack, so that needs a SOCKS proxy standing in for Tor on that port.
`up.sh` prints the `[model.zkapi]` settings to use (`packages/agent/agent_core/providers/zkapi.md`).

## What the patches change
Both are marked `LOCAL TEST BUILD ONLY` in their commit messages: they are for this stack, not for a real deployment.
- `patches/zkapi-local-dev.diff` (against `ethereum/zkapi` at the commit pinned in `setup.sh`): lets the
  client use a deployment on this machine (`ZKAPI_LOCAL_DEPLOYMENT`, `ZKAPI_LOCAL_INFERENCE_BASE`,
  `ZKAPI_LOCAL_VERIFIER_URL`), adds `--hold` to the acceptance harness so the stack stays up with a client
  profile, uses the mock price feed, lets the mocks serve models and any chat request (each still charged
  per key), and can forward chats to OpenRouter.
- `patches/oa-clientd-local.diff` (against `OpenAnonymity/oa-chat/oa-clientd` at the pinned commit): allows
  plain HTTP to loopback, so the relay can talk to the local stack.

## The client as a binary, for macOS and Linux
`./build-dist.sh` (on a Mac) builds `zkapi-clientd` and `zkapi-walletd` with our patches and the dev proving
keys, into `$ZKAPI_HOME/dist/zkapi-clientd-local_<os>_<arch>.tar.gz` with a `.sha256`:

```
./build-dist.sh               for this Mac (built natively: the Rust companion does not cross-compile)
./build-dist.sh linux-amd64   for Linux x86-64: Go cross-compiles, the companion builds in a linux/amd64
                              Docker container (emulated on Apple Silicon, a few minutes)
```

It installs its own Go, rustup and Rust under `$ZKAPI_HOME/toolchains`, so a Rust or Go already on the machine
is neither used nor changed; delete that folder to remove them. The Linux `zkapi-walletd` needs OpenSSL 3
(`libssl3`: Debian 12, Ubuntu 22.04 or newer). The stack itself still runs only on Linux (below). Windows is
not built: upstream builds only macOS and Linux.

## Needs
Linux x86-64, Docker (usable without `sudo`), `git`, `patch`, `curl`, `sha256sum`, `script`, `python3`, about
2 GB of disk. The first `setup` compiles Rust and Go: expect a long wait. The scripts and `./ethps zkapi`
stop with a message anywhere else.

**Windows and macOS are not supported.** Not because of ETHPS: the stack's containers reach each other and
ETHPS over the host's network (`docker run --network host`), which Docker Desktop does not provide by default
(its containers run in a VM), and `setup.sh` downloads the Linux x86-64 build of Foundry (no Apple Silicon
build, no Windows one). It has only been run on Linux. Making it work elsewhere means redoing its networking
(for example both containers on one Docker network with published ports) and choosing the Foundry build by
architecture; nobody has tried that, and WSL2 on Windows is untried too.

**What works on every system:** everything on ETHPS's side: `model.provider = "zkapi"` with a zkAPI client
you run some other way, the client check and warning, the debug log, and `./ethps zkapi status` (it only
probes the client's address).

## The Sepolia client bundle
`bundle.sh` is the one script here that builds the real, unpatched client: the bundle `./ethps setup` installs
for the zkapi model on Sepolia (`packages/agent/agent_core/providers/zkapi.md`, "The client ETHPS runs"). It uses
the zkAPI commit `setup.sh` pins, builds linux-x64 in this folder's Docker image or darwin-arm64 and darwin-x64
natively on a Mac (its companion links Apple's frameworks: no Mac, use `.github/workflows/zkapi-client-bundle.yml`,
which runs it on a GitHub macOS runner), and writes the hashes into `scripts/ethps/zkapi-bundle.json`.

## Updating
`setup.sh` pins the upstream commits. To move to a newer zkAPI: clone it at the new commit, re-apply the
patch by hand (resolve what moved), make the patch again with plain `git diff` (not `format-patch`, which
adds an author name and e-mail), update the pins, delete `$ZKAPI_HOME`, and run setup again.

## Licences
See `NOTICE.md`.
