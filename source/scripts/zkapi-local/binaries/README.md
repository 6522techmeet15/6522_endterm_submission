# Prebuilt zkAPI client

Built by `../build-dist.sh` from the commits pinned in `../setup.sh`, with our patches (`../patches/`). Each tarball
holds `zkapi-clientd`, `zkapi-walletd` and `share/zkapi-clientd/proof-setup/` (zkAPI's `v2-concession-dev` keys).

| File | For |
|---|---|
| `zkapi-clientd-local_darwin_arm64.tar.gz` | macOS on Apple Silicon |
| `zkapi-clientd-local_linux_amd64.tar.gz` | Linux x86-64; `zkapi-walletd` needs OpenSSL 3 (`libssl3`) |

Check a download with `shasum -a 256 -c <file>.sha256`.

**LOCAL TEST BUILD ONLY.** The companion is built with `zkapi-proof/dev-setup`, for the local stack's dev-setup
vault (`../README.md`). Not for the real zkAPI service, mainnet or real funds.

Rebuild after changing the pins or patches, and replace these files: `./build-dist.sh` and
`./build-dist.sh linux-amd64` on a Mac, then copy `$ZKAPI_HOME/dist/*.tar.gz*` here.

Licences: see `../NOTICE.md`. `LICENSE-zkapi-clientd` and `LICENSE-oa-clientd` are those components' own licence files.
