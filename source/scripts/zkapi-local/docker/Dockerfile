# Toolchain for running zkAPI (ethereum/zkapi) locally: their versions, nothing on the host.
#   Rust 1.99.0 (rust-toolchain.toml), Node 24 (package.json engines),
#   Foundry v1.5.1 (their CI), Go 1.25 (zkapi-clientd/go.mod).
FROM node:24-bookworm AS node
FROM golang:1.25-bookworm AS go

FROM rust:1.99-bookworm
RUN apt-get update \
 && apt-get install -y --no-install-recommends pkg-config libssl-dev clang git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
# Foundry from its GitHub release, downloaded on the host (ghcr.io refuses this machine's pulls and
# the build cannot reach GitHub's asset host) and checked against the release digest:
#   sha256 73640b01bd9ed29fdb4965085099371f8cf0dbbec3e2086cf54564efc4dcfe88
COPY foundry_v1.5.1_linux_amd64.tar.gz /tmp/foundry.tar.gz
RUN echo "73640b01bd9ed29fdb4965085099371f8cf0dbbec3e2086cf54564efc4dcfe88  /tmp/foundry.tar.gz" | sha256sum -c \
 && tar -xzf /tmp/foundry.tar.gz -C /usr/local/bin forge anvil cast && rm /tmp/foundry.tar.gz
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx
COPY --from=go /usr/local/go /usr/local/go
ENV PATH=/usr/local/go/bin:$PATH
WORKDIR /work/zkapi
