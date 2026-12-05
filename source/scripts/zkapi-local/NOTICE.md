# Notices

The patches in `patches/` are modifications of other people's software. They contain only the changed lines
(plus their context lines). The software itself is not copied into this repository: `setup.sh` downloads it at
pinned commits from its public repositories.

| Software | Used here | Licence |
|---|---|---|
| zkAPI, <https://github.com/ethereum/zkapi> | `patches/zkapi-local-dev.diff` modifies it | `MIT OR Apache-2.0` (its `Cargo.toml`) |
| oa-clientd, from <https://github.com/OpenAnonymity/oa-chat> | `patches/oa-clientd-local.diff` modifies it | MIT, Copyright (c) 2026 Open Anonymity Team (its `LICENSE`) |
| Foundry, <https://github.com/foundry-rs/foundry> | downloaded by `setup.sh` into the Docker image | see its repository |

These notices are as read from the files named above; they are not legal advice. The patched sources exist only
on a developer's machine.

`binaries/` holds builds of the patched zkAPI client (`zkapi-clientd`, which includes oa-clientd, and
`zkapi-walletd`) for local testing, inside this private repository. They carry the licences above: zkAPI's
`MIT OR Apache-2.0` (its `Cargo.toml`; `binaries/LICENSE-zkapi-clientd` is the file in its `zkapi-clientd/`
folder) and oa-clientd's MIT licence (`binaries/LICENSE-oa-clientd`). They also contain the Go and Rust
libraries those programs depend on, under those libraries' own licences.
