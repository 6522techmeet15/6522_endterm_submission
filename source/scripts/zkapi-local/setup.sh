#!/usr/bin/env bash
# One-time setup of the local zkAPI test stack, from this repository alone (nothing else to clone or copy).
#   ./setup.sh            fetch, image, then build
#   ./setup.sh fetch      download the zkAPI sources at the pinned commits and apply our patches
#   ./setup.sh image      download Foundry (checked against its digest) and build the Docker image
#   ./setup.sh build      compile zkAPI's Rust daemons, its contracts and the Go client, inside that image
# Everything goes to $ZKAPI_HOME (default .ethps-local/zkapi, gitignored). Run it again any time: it
# redoes only what is missing. To start over, delete that folder (and `docker rmi zkapi-local:dev`).
# Needs: git, patch, curl, sha256sum, Docker. Linux x86-64 (the Foundry build below). About 5 GB of disk
# in $ZKAPI_HOME and a long first build (Rust).
# See README.md for what this is and what it is not.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

# The exact upstream commits our patches were made against. Upstream moves: bump these only together
# with a re-made patch (README.md, "Updating").
ZKAPI_URL=https://github.com/ethereum/zkapi.git
ZKAPI_COMMIT=6fb229af085f3156b5f25466c20de605cdcac476
OA_URL=https://github.com/OpenAnonymity/oa-chat.git
OA_COMMIT=afd3ddd3f7d84f65fa569eabea7b11fcba9e2928   # the module zkapi-clientd pins in its go.mod
FOUNDRY_VERSION=v1.5.1
FOUNDRY_SHA256=73640b01bd9ed29fdb4965085099371f8cf0dbbec3e2086cf54564efc4dcfe88
FOUNDRY_FILE="foundry_${FOUNDRY_VERSION}_linux_amd64.tar.gz"

fetch_at() { # url commit dest: a clone of url checked out at commit (skipped when dest already is)
    if [ -d "$3/.git" ] && [ "$(git -C "$3" rev-parse HEAD)" = "$2" ]; then return 0; fi
    rm -rf "$3"
    git clone --quiet "$1" "$3"
    git -C "$3" checkout --quiet "$2"
}

fetch_step() {
    need git patch
    mkdir -p "$ZKAPI_HOME"
    local marker="$ZKAPI_HOME/.source-ready"
    if [ -f "$marker" ] && [ "$(cat "$marker")" = "$ZKAPI_COMMIT $OA_COMMIT" ]; then
        echo "sources: already in place ($ZKAPI_HOME/zkapi)"; return 0
    fi
    rm -f "$marker"
    echo "sources: zkAPI at ${ZKAPI_COMMIT:0:7}..."
    rm -rf "$ZKAPI_HOME/zkapi"
    fetch_at "$ZKAPI_URL" "$ZKAPI_COMMIT" "$ZKAPI_HOME/zkapi"
    patch -p1 -s -d "$ZKAPI_HOME/zkapi" -i "$SCRIPTS/patches/zkapi-local-dev.diff"
    echo "sources: oa-clientd (from oa-chat) at ${OA_COMMIT:0:7}..."
    fetch_at "$OA_URL" "$OA_COMMIT" "$ZKAPI_HOME/oa-chat-src"
    mkdir -p "$ZKAPI_HOME/zkapi/third_party"
    rm -rf "$ZKAPI_HOME/zkapi/third_party/oa-clientd"
    cp -r "$ZKAPI_HOME/oa-chat-src/oa-clientd" "$ZKAPI_HOME/zkapi/third_party/oa-clientd"
    rm -rf "$ZKAPI_HOME/zkapi/third_party/oa-clientd/.git"
    patch -p1 -s -d "$ZKAPI_HOME/zkapi/third_party/oa-clientd" -i "$SCRIPTS/patches/oa-clientd-local.diff"
    rm -rf "$ZKAPI_HOME/oa-chat-src"
    echo "$ZKAPI_COMMIT $OA_COMMIT" > "$marker"
    echo "sources: done"
}

image_step() {
    need_linux_x86
    need docker curl sha256sum
    local dir="$ZKAPI_HOME/docker" tar="$ZKAPI_HOME/docker/$FOUNDRY_FILE"
    mkdir -p "$dir"
    # Downloaded here, not by `docker build`: the build step cannot always reach GitHub's asset host.
    if ! { [ -f "$tar" ] && echo "$FOUNDRY_SHA256  $tar" | sha256sum -c --status; }; then
        echo "image: downloading Foundry $FOUNDRY_VERSION..."
        curl -fsSL --retry 3 -o "$tar" "https://github.com/foundry-rs/foundry/releases/download/$FOUNDRY_VERSION/$FOUNDRY_FILE"
        echo "$FOUNDRY_SHA256  $tar" | sha256sum -c --status || { rm -f "$tar"; echo "Foundry's digest does not match; deleted the download." >&2; exit 1; }
    fi
    if docker image inspect "$IMAGE" >/dev/null 2>&1; then
        echo "image: $IMAGE already built (docker rmi $IMAGE to rebuild)"; return 0
    fi
    echo "image: building $IMAGE (Rust, Node, Go, Foundry; this takes a while the first time)..."
    docker build -t "$IMAGE" -f "$SCRIPTS/docker/Dockerfile" "$dir"
}

build_step() {
    need_linux_x86
    need docker
    local marker="$ZKAPI_HOME/.build-ready"
    if [ -f "$marker" ] && [ "$(cat "$marker")" = "$ZKAPI_COMMIT $OA_COMMIT" ]; then
        echo "build: already built"; return 0
    fi
    [ -d "$ZKAPI_HOME/zkapi" ] || { echo "No sources yet: run ./setup.sh fetch first." >&2; exit 1; }
    docker image inspect "$IMAGE" >/dev/null 2>&1 || { echo "No image $IMAGE yet: run ./setup.sh image first." >&2; exit 1; }
    rm -f "$marker"
    echo "build: compiling in $IMAGE (many minutes the first time; later runs are cached under $ZKAPI_HOME/.cache)..."
    # What zkAPI's own scripts/run-v2-acceptance.sh builds before it runs, then the Go client.
    "$SCRIPTS/dev.sh" bash -euc '
        npm ci --prefix docker/aws/signer --ignore-scripts --no-audit --no-fund
        cargo build --locked --release --target-dir target/acceptance             --features zkapi-cli/adversary,zkapi-proof/dev-setup             -p zkapi-cli --bin zkapi             -p zkapi-serverd --bin zkapi-challenged --example v2_acceptance_wallet             -p zkapi-indexerd --bin zkapi-indexerd             -p zkapi-companion --bin zkapi-walletd
        (cd protocol/contracts && forge build)
        (cd demo/contracts && forge build)
        (cd zkapi-clientd && mkdir -p bin && go build -trimpath -o bin/zkapi-clientd-local ./cmd/zkapi-clientd)
    '
    echo "$ZKAPI_COMMIT $OA_COMMIT" > "$marker"
    echo "build: done"
}

case "${1:-all}" in
    fetch) fetch_step ;;   # any OS: also used by build-macos.sh
    image) image_step ;;
    build) build_step ;;
    all) need_linux_x86; fetch_step; image_step; build_step ;;
    *) echo "Usage: $0 [fetch|image|build]" >&2; exit 2 ;;
esac
echo "Setup done. Start the stack with: ./up.sh   (or ./ethps zkapi up)"
