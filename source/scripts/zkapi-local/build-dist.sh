#!/usr/bin/env bash
# Builds the zkAPI client with our local-stack patches (#530): zkapi-clientd (Go) and its proving companion
# zkapi-walletd (Rust), packaged the way upstream's zkapi-clientd/scripts/build-native.sh does.
#   ./build-dist.sh               this Mac (darwin, its own architecture)
#   ./build-dist.sh linux-amd64   Linux x86-64, from this Mac: Go cross-compiles, the Rust companion is built
#                                 in a linux/amd64 Docker container (emulated on Apple Silicon: slow)
# Output: $ZKAPI_HOME/dist/zkapi-clientd-local_<os>_<arch>.tar.gz, its .sha256 and the unpacked folder.
# Run on macOS. Not Windows: upstream builds only darwin and linux.
#
# Its own toolchains, apart from any already on this machine: Go and rustup/cargo under
# $ZKAPI_HOME/toolchains (toolchains.sh says how; nothing outside it is changed). The Linux build's Rust is the one in the container image; its cargo cache is $ZKAPI_HOME/toolchains/cargo-<target>.
#
# The companion is built with zkapi-proof's dev-setup feature and ships protocol/setup/v2-concession-dev:
# it is for the local test stack (a vault deployed with the dev setup), LOCAL TEST BUILD ONLY. Needs git,
# patch, curl, shasum, Docker (Go always builds in a container) and about 12 GB of disk (mostly the Rust builds).
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"
. "$(dirname "${BASH_SOURCE[0]}")/toolchains.sh"

[ "$(uname -s)" = Darwin ] || { echo "build-dist.sh runs on macOS only (this is $(uname -s)). On Linux use ./setup.sh." >&2; exit 1; }
case "$(uname -m)" in
    arm64)  HOST_ARCH=arm64 ;;
    x86_64) HOST_ARCH=amd64 ;;
    *) echo "Unsupported Mac architecture: $(uname -m)" >&2; exit 1 ;;
esac
case "${1:-darwin}" in
    darwin)      OS=darwin; ARCH=$HOST_ARCH ;;
    linux-amd64) OS=linux;  ARCH=amd64 ;;
    *) echo "Usage: $0 [darwin|linux-amd64]" >&2; exit 2 ;;
esac
need git patch curl shasum tar
need docker
RUST_TOOLCHAIN=1.99.0       # zkAPI's rust-toolchain.toml at the commit pinned in setup.sh
LINUX_RUST_IMAGE=rust:1.99-bookworm   # the base of docker/Dockerfile, which the Linux stack builds with
LINUX_RUST_TOOLCHAIN=1.99.1           # what that image holds (dev.sh sets the same)

export RUSTUP_TOOLCHAIN="$RUST_TOOLCHAIN"
if [ "$OS" = darwin ]; then own_toolchains go rust; else own_toolchains go; fi
if [ "$OS" = darwin ]; then
    rustup toolchain list | grep -q "^$RUST_TOOLCHAIN" || rustup toolchain install "$RUST_TOOLCHAIN" --profile minimal
    # Say which cargo runs, so there is no doubt it is not the system's.
    echo "toolchain: $(command -v cargo) ($(cargo --version))"
    case "$(command -v cargo)" in "$CARGO_HOME"/*) ;; *) echo "cargo is not the one in $CARGO_HOME; stopping." >&2; exit 1 ;; esac
fi

"$SCRIPTS/setup.sh" fetch
SRC="$ZKAPI_HOME/zkapi"

# The tarballs are committed, so nothing in them may name this machine's folders or user: every build below
# maps local paths to neutral ones, and no_local_paths stops before packaging if one is left.
echo "build: zkapi-clientd for $OS/$ARCH (Go $GO_VERSION in a container, so its paths are /src and /go)..."
stage="$ZKAPI_HOME/dist/zkapi-clientd-local_${OS}_$ARCH"
rm -rf "$stage"; mkdir -p "$stage/share/zkapi-clientd/proof-setup"
# Not the Mac's Go: -trimpath leaves the full module-cache path of assembly files that other ones #include
# (gnark-crypto's element_6w_amd64.s). CGO is off, so a Linux container builds the darwin binary the same way.
mkdir -p "$TC/gopath/pkg/mod" "$TC/go-build-docker"
docker run --rm --user "$(id -u):$(id -g)" \
    -v "$SRC:/src" -v "$TC/gopath/pkg/mod:/go/pkg/mod" -v "$TC/go-build-docker:/gocache" -v "$stage:/out" \
    -w /src/zkapi-clientd -e HOME=/tmp -e GOPATH=/go -e GOMODCACHE=/go/pkg/mod -e GOCACHE=/gocache -e GOTOOLCHAIN=local \
    -e CGO_ENABLED=0 -e GOOS=$OS -e GOARCH=$ARCH \
    "golang:$GO_VERSION-bookworm" go build -trimpath -buildvcs=false -ldflags="-s -w" -o /out/zkapi-clientd ./cmd/zkapi-clientd

target="$OS-$ARCH"
echo "build: zkapi-walletd for $OS/$ARCH (Rust; many minutes the first time, cached in $SRC/target/$target)..."
cargo_args=(build --release --locked --target-dir "target/$target" --features zkapi-proof/dev-setup -p zkapi-companion --bin zkapi-walletd)
if [ "$OS" = darwin ]; then
    # Panic messages hold each crate's source path. When several prefixes match, rustc uses the last one,
    # so $HOME (anything else under it) comes first.
    remap="--remap-path-prefix=$HOME=/home --remap-path-prefix=$CARGO_HOME=/cargo --remap-path-prefix=$RUSTUP_HOME=/rustup --remap-path-prefix=$SRC=/src"
    (cd "$SRC" && RUSTFLAGS="${RUSTFLAGS:+$RUSTFLAGS }$remap" cargo "${cargo_args[@]}")
else
    image="zkapi-local:rust-$target"
    if ! docker image inspect "$image" >/dev/null 2>&1; then
        echo "build: image $image ($LINUX_RUST_IMAGE with the packages docker/Dockerfile adds)..."
        docker build --platform "linux/$ARCH" -t "$image" - <<EOF
FROM $LINUX_RUST_IMAGE
RUN apt-get update && apt-get install -y --no-install-recommends pkg-config libssl-dev clang && rm -rf /var/lib/apt/lists/*
EOF
    fi
    mkdir -p "$TC/cargo-$target"
    docker run --rm --platform "linux/$ARCH" --user "$(id -u):$(id -g)" \
        -v "$SRC:/src" -v "$TC/cargo-$target:/cargo-cache" -w /src \
        -e HOME=/tmp -e CARGO_HOME=/cargo-cache -e RUSTUP_TOOLCHAIN="$LINUX_RUST_TOOLCHAIN" \
        "$image" bash -c 'export PATH=/usr/local/cargo/bin:$PATH; cargo "$@"' cargo "${cargo_args[@]}"
fi
install -m 755 "$SRC/target/$target/release/zkapi-walletd" "$stage/zkapi-walletd"

cp -R "$SRC/protocol/setup/v2-concession-dev/." "$stage/share/zkapi-clientd/proof-setup/"
for f in request.pk request.vk withdrawal.pk withdrawal.vk manifest.json; do
    [ -s "$stage/share/zkapi-clientd/proof-setup/$f" ] || { echo "protocol/setup/v2-concession-dev has no $f" >&2; exit 1; }
done
no_local_paths() { # file...: stop if one holds $HOME, this user's name, a /Users/ path or the repo's folder
    local user found=0 f p
    user="$(id -un)"
    for f in "$@"; do
        for p in "$HOME" "/Users/" "$(dirname "$REPO_ROOT")"; do
            LC_ALL=C grep -a -q -F -- "$p" "$f" && { echo "local path left: $p in $f" >&2; found=1; }
        done
        LC_ALL=C grep -a -q -i -F -- "$user" "$f" && { echo "user name left: $user in $f" >&2; found=1; }
    done
    [ "$found" = 0 ] || { echo "Not packaging: the build above still names this machine." >&2; exit 1; }
}
files=(); while IFS= read -r f; do files+=("$f"); done < <(find "$stage" -type f)
no_local_paths "${files[@]}"
# Owner root, no macOS metadata: a listing (tar -tv) would otherwise show this user's name and group.
COPYFILE_DISABLE=1 tar --uid 0 --gid 0 --uname root --gname root --no-mac-metadata --no-xattrs \
    -czf "$stage.tar.gz" -C "$(dirname "$stage")" "$(basename "$stage")"
listing="$(mktemp)"; tar -tvzf "$stage.tar.gz" > "$listing"
no_local_paths "$listing"; rm -f "$listing"
(cd "$(dirname "$stage")" && shasum -a 256 "$(basename "$stage").tar.gz" > "$(basename "$stage").tar.gz.sha256")
echo "Done: $stage.tar.gz"
