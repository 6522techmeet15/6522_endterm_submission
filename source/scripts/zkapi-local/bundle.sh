#!/usr/bin/env bash
# Builds the zkAPI client bundles that `./ethps setup` installs for the chat page's zkAPI model on Sepolia
# (scripts/ethps/zkapi-client.mjs). Unlike the rest of this folder it is the real, unpatched client: the same
# upstream commit as setup.sh, built as zkAPI's docs/DEVELOPMENT.md ("Sepolia staging bundle") says.
#   ./bundle.sh [platform...]   build, pack, and write each bundle's hashes into scripts/ethps/zkapi-bundle.json
# Without platforms, where it runs decides what it builds:
#   Linux x86-64   linux-x64, inside this folder's Docker image (setup.sh image)
#   macOS          darwin-arm64 and darwin-x64, natively (an Apple Silicon Mac builds both; an Intel Mac
#                  builds darwin-x64 unless rustup can add aarch64-apple-darwin). The companion links Apple's
#                  frameworks, so it can only be built on a Mac (a GitHub Actions macOS runner will do:
#                  .github/workflows/zkapi-client-bundle.yml). Needs Xcode's command-line tools; uses the rustup
#                  and Go on PATH, or, when either is missing, its own under $ZKAPI_HOME/toolchains (toolchains.sh).
# A Mac with Docker can also build linux-x64 (`./bundle.sh darwin-arm64 darwin-x64 linux-x64`), in a linux/amd64
# rust:bookworm container like build-dist.sh's.
# The archives are published, so nothing in them may name the build machine's folders or user: Go builds in a
# golang container when Docker is there (its paths are /src and /go; -trimpath alone leaves the module-cache
# path of #include'd assembly), the Mac's Rust build remaps its paths, and no_local_paths stops before packing
# if one is left.
# Output: $ZKAPI_HOME/bundle/ethps-zkapi-client-<platform>.tar.gz (gitignored). Each bundle holds:
#   zkapi-clientd   the client (Go)
#   zkapi-walletd   its wallet companion (Rust), built with zkapi-proof/dev-setup: Sepolia's proofs use
#                   zkAPI's committed development setup, which only such a companion loads
#   setup/          that setup's files (protocol/setup/v2-concession-dev), checked by the companion
#   LICENSE         the client's licence (zkapi-clientd/LICENSE)
# Then attach the archives to this (private) repository's release named in zkapi-bundle.json: the command is
# printed at the end. Test ETH only: Sepolia, never mainnet.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"
need git python3

ZKAPI_URL=https://github.com/ethereum/zkapi.git
ZKAPI_COMMIT="$(sed -n 's/^ZKAPI_COMMIT=//p' "$SCRIPTS/setup.sh")"
SRC="$ZKAPI_HOME/sepolia-src"
OUT="$ZKAPI_HOME/bundle"
PINS="$REPO_ROOT/scripts/ethps/zkapi-bundle.json"
SETUP_DIR=protocol/setup/v2-concession-dev
RUST_TOOLCHAIN=1.99.1
GO_IMAGE_VERSION="$(sed -n 's/^GO_VERSION=\([0-9.]*\).*/\1/p' "$SCRIPTS/toolchains.sh")"
LINUX_RUST_IMAGE=rust:1.99-bookworm   # as build-dist.sh: the base of docker/Dockerfile

# A clean checkout at the pinned commit (never the patched one in $ZKAPI_HOME/zkapi).
mkdir -p "$ZKAPI_HOME"
if ! { [ -e "$SRC/.git" ] && [ "$(git -C "$SRC" rev-parse HEAD)" = "$ZKAPI_COMMIT" ] && [ -z "$(git -C "$SRC" status --porcelain --untracked-files=no)" ]; }; then
    echo "bundle: fetching zkAPI at ${ZKAPI_COMMIT:0:7}..."
    rm -rf "$SRC"
    git clone --quiet "$ZKAPI_URL" "$SRC"
    git -C "$SRC" checkout --quiet "$ZKAPI_COMMIT"
fi

# Builds one platform into $SRC/target/ethps-bundle/<platform>/{zkapi-clientd,zkapi-walletd}.
build_linux_docker() {
    need_linux_x86
    need docker
    docker image inspect "$IMAGE" >/dev/null 2>&1 || "$SCRIPTS/setup.sh" image
    echo "bundle: compiling linux-x64 in $IMAGE (many minutes the first time; cached under $ZKAPI_HOME/.cache)..."
    mkdir -p "$ZKAPI_HOME/.cache/home"
    docker run --rm -i --network host --user "$(id -u):$(id -g)" \
      -v "$ZKAPI_HOME:/work" -w /work/sepolia-src \
      -e HOME=/work/.cache/home \
      -e CARGO_HOME=/work/.cache/cargo \
      -e GOPATH=/work/.cache/go -e GOCACHE=/work/.cache/go-build -e GOMODCACHE=/work/.cache/go/pkg/mod \
      -e RUSTUP_TOOLCHAIN="$RUST_TOOLCHAIN" \
      "$IMAGE" bash -euc '
        cargo build --release --locked -p zkapi-companion --bin zkapi-walletd --features zkapi-proof/dev-setup
        (cd zkapi-clientd && CGO_ENABLED=0 go build -trimpath -o ../target/ethps-bundle/linux-x64/zkapi-clientd ./cmd/zkapi-clientd)
        install -m 755 target/release/zkapi-walletd target/ethps-bundle/linux-x64/zkapi-walletd
      '
}

have_docker() { command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; }

build_go() { # goos go-arch dest: zkapi-clientd, in a golang container when Docker is there
    local goos="$1" goarch="$2" dest="$3"
    if have_docker; then
        mkdir -p "$ZKAPI_HOME/.cache/bundle-go-mod" "$ZKAPI_HOME/.cache/bundle-go-build"
        docker run --rm --user "$(id -u):$(id -g)" \
            -v "$SRC:/src" -v "$ZKAPI_HOME/.cache/bundle-go-mod:/go/pkg/mod" -v "$ZKAPI_HOME/.cache/bundle-go-build:/gocache" \
            -v "$dest:/out" -w /src/zkapi-clientd \
            -e HOME=/tmp -e GOPATH=/go -e GOMODCACHE=/go/pkg/mod -e GOCACHE=/gocache -e GOTOOLCHAIN=local \
            -e CGO_ENABLED=0 -e GOOS="$goos" -e GOARCH="$goarch" \
            "golang:$GO_IMAGE_VERSION-bookworm" go build -trimpath -buildvcs=false -o /out/zkapi-clientd ./cmd/zkapi-clientd
    else
        (cd "$SRC/zkapi-clientd" && CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" go build -trimpath -buildvcs=false -o "$dest/zkapi-clientd" ./cmd/zkapi-clientd)
    fi
}

build_darwin() { # platform rust-target go-arch
    if ! command -v rustup >/dev/null 2>&1 || ! { have_docker || command -v go >/dev/null 2>&1; }; then
        . "$SCRIPTS/toolchains.sh"
        own_toolchains go rust
    fi
    need cargo rustup
    local platform="$1" target="$2" goarch="$3" dest="$SRC/target/ethps-bundle/$1"
    echo "bundle: compiling $platform natively (many minutes the first time)..."
    rustup toolchain install "$RUST_TOOLCHAIN" --profile minimal >/dev/null
    rustup target add --toolchain "$RUST_TOOLCHAIN" "$target" >/dev/null
    mkdir -p "$dest"
    # Panic messages hold each crate's source path. When several prefixes match, rustc uses the last one, so
    # $HOME (anything else under it) comes first.
    local remap="--remap-path-prefix=$HOME=/home --remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo"
    remap+=" --remap-path-prefix=${RUSTUP_HOME:-$HOME/.rustup}=/rustup --remap-path-prefix=$SRC=/src"
    # macOS 13 is the oldest zkAPI supports (zkapi-clientd/docs/CLI_PACKAGING.md).
    (cd "$SRC" && MACOSX_DEPLOYMENT_TARGET=13.0 RUSTUP_TOOLCHAIN="$RUST_TOOLCHAIN" RUSTFLAGS="${RUSTFLAGS:+$RUSTFLAGS }$remap" \
        cargo build --release --locked --target "$target" -p zkapi-companion --bin zkapi-walletd --features zkapi-proof/dev-setup)
    install -m 755 "$SRC/target/$target/release/zkapi-walletd" "$dest/zkapi-walletd"
    build_go darwin "$goarch" "$dest"
}

build_linux_from_mac() { # linux-x64 in a linux/amd64 container (emulated on Apple Silicon: slow the first time)
    have_docker || { echo "bundle: building linux-x64 on a Mac needs Docker running." >&2; exit 1; }
    local image=zkapi-local:rust-linux-amd64 dest="$SRC/target/ethps-bundle/linux-x64"
    if ! docker image inspect "$image" >/dev/null 2>&1; then
        echo "bundle: image $image ($LINUX_RUST_IMAGE with the packages docker/Dockerfile adds)..."
        docker build --platform linux/amd64 -t "$image" - <<EOF
FROM $LINUX_RUST_IMAGE
RUN apt-get update && apt-get install -y --no-install-recommends pkg-config libssl-dev clang && rm -rf /var/lib/apt/lists/*
EOF
    fi
    echo "bundle: compiling linux-x64 in $image (many minutes the first time)..."
    mkdir -p "$ZKAPI_HOME/toolchains/cargo-linux-amd64" "$dest"
    docker run --rm --platform linux/amd64 --user "$(id -u):$(id -g)" \
        -v "$SRC:/src" -v "$ZKAPI_HOME/toolchains/cargo-linux-amd64:/cargo-cache" -w /src \
        -e HOME=/tmp -e CARGO_HOME=/cargo-cache -e RUSTUP_TOOLCHAIN="$RUST_TOOLCHAIN" \
        "$image" bash -euc 'export PATH=/usr/local/cargo/bin:$PATH
            cargo build --release --locked --target-dir target/linux-x64 -p zkapi-companion --bin zkapi-walletd --features zkapi-proof/dev-setup'
    install -m 755 "$SRC/target/linux-x64/release/zkapi-walletd" "$dest/zkapi-walletd"
    build_go linux amd64 "$dest"
}

host="$(uname -s)-$(uname -m)"
if [ "$#" -gt 0 ]; then
    PLATFORMS=("$@")
else
    case "$host" in
        Linux-x86_64)  PLATFORMS=(linux-x64) ;;
        Darwin-arm64)  PLATFORMS=(darwin-arm64 darwin-x64) ;;
        Darwin-x86_64) PLATFORMS=(darwin-x64) ;;
        *) echo "bundle.sh builds on Linux x86-64 (with Docker) or macOS, not on $(uname -s) $(uname -m)." >&2; exit 1 ;;
    esac
fi
for platform in "${PLATFORMS[@]}"; do
    case "$host:$platform" in
        Linux-x86_64:linux-x64) build_linux_docker ;;
        Darwin-*:linux-x64)     build_linux_from_mac ;;
        Darwin-arm64:darwin-arm64) build_darwin darwin-arm64 aarch64-apple-darwin arm64 ;;
        Darwin-*:darwin-x64)    build_darwin darwin-x64 x86_64-apple-darwin amd64 ;;
        *) echo "bundle.sh cannot build $platform on $host." >&2; exit 1 ;;
    esac
done

no_local_paths() { # file...: stop if one holds $HOME, this user's name, a /Users/ path or the repo's folder
    local user found=0 f p
    user="$(id -un)"
    for f in "$@"; do
        for p in "$HOME" "/Users/" "-Users-" "$(dirname "$REPO_ROOT")" "$ZKAPI_HOME"; do
            LC_ALL=C grep -a -q -F -- "$p" "$f" && { echo "local path left: $p in $f" >&2; found=1; }
        done
        LC_ALL=C grep -a -q -i -F -- "$user" "$f" && { echo "user name left: $user in $f" >&2; found=1; }
    done
    [ "$found" = 0 ] || { echo "Not packing: the build above still names this machine." >&2; exit 1; }
}
for platform in "${PLATFORMS[@]}"; do
    no_local_paths "$SRC/target/ethps-bundle/$platform/zkapi-clientd" "$SRC/target/ethps-bundle/$platform/zkapi-walletd"
done

# Packs each platform reproducibly (sorted names, fixed times and owners: the same on GNU and BSD systems) and
# writes its file hashes into zkapi-bundle.json, keeping the other platforms' entries.
mkdir -p "$OUT"
python3 - "$SRC" "$SETUP_DIR" "$OUT" "$PINS" "$ZKAPI_COMMIT" "${PLATFORMS[@]}" <<'PY'
import gzip, hashlib, io, json, os, sys, tarfile
src, setup_dir, out, pins_file, commit, *platforms = sys.argv[1:]
pins = json.load(open(pins_file))
if pins["zkapi_commit"] != commit:
    sys.exit(f"zkapi-bundle.json pins zkAPI {pins['zkapi_commit'][:7]} but setup.sh pins {commit[:7]}: update the release tag and every platform together.")
for platform in platforms:
    built = os.path.join(src, "target", "ethps-bundle", platform)
    files = {"zkapi-clientd": (os.path.join(built, "zkapi-clientd"), 0o755), "zkapi-walletd": (os.path.join(built, "zkapi-walletd"), 0o755), "LICENSE": (os.path.join(src, "zkapi-clientd", "LICENSE"), 0o644)}
    for name in sorted(os.listdir(os.path.join(src, setup_dir))):
        files[f"setup/{name}"] = (os.path.join(src, setup_dir, name), 0o644)
    asset = f"ethps-zkapi-client-{platform}.tar.gz"
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w", format=tarfile.PAX_FORMAT) as tar:
        dirs = sorted({os.path.dirname(n) for n in files if os.path.dirname(n)})
        for d in dirs:
            info = tarfile.TarInfo(d)
            info.type, info.mode, info.mtime = tarfile.DIRTYPE, 0o755, 0
            tar.addfile(info)
        for name in sorted(files):
            path, mode = files[name]
            data = open(path, "rb").read()
            info = tarfile.TarInfo(name)
            info.size, info.mode, info.mtime = len(data), mode, 0
            tar.addfile(info, io.BytesIO(data))
    with open(os.path.join(out, asset), "wb") as f, gzip.GzipFile(fileobj=f, mode="wb", mtime=0, filename="") as gz:
        gz.write(raw.getvalue())
    pins["platforms"][platform] = {"asset": asset, "files": {n: hashlib.sha256(open(p, "rb").read()).hexdigest() for n, (p, _) in sorted(files.items())}}
    print(f"bundle: {out}/{asset} ({os.path.getsize(os.path.join(out, asset)) // 1_000_000} MB)")
pins["platforms"] = dict(sorted(pins["platforms"].items()))
with open(pins_file, "w") as f:
    json.dump(pins, f, indent=2)
    f.write("\n")
print(f"bundle: hashes written to {pins_file}")
PY
TAG="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["tag"])' "$PINS")"
echo "Attach the archives to the release $TAG of this repository (check it is private first: gh repo view --json visibility):"
echo "  gh release create $TAG --prerelease --title $TAG --notes 'zkAPI client ${ZKAPI_COMMIT:0:7}'   (once)"
echo "  gh release upload $TAG --clobber $(for p in "${PLATFORMS[@]}"; do printf '%s ' "$OUT/ethps-zkapi-client-$p.tar.gz"; done)"
