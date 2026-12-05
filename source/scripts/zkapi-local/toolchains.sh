#!/usr/bin/env bash
# Go and rustup of our own for the Mac builds (build-dist.sh, and bundle.sh on a Mac without them), sourced
# after common.sh. They go under $ZKAPI_HOME/toolchains (gitignored), each download checked against a pinned
# digest. Nothing goes in ~/.cargo, ~/.rustup or /usr/local, no shell profile is changed, and the PATH,
# RUSTUP_HOME and CARGO_HOME set here last only while the script that sources this runs. Delete
# $ZKAPI_HOME/toolchains to remove them.
#   own_toolchains go          Go only
#   own_toolchains go rust     Go and rustup (the caller installs the Rust toolchain it pins)

GO_VERSION=1.25.14          # zkapi-clientd/go.mod: go 1.25
RUSTUP_VERSION=1.28.2
case "$(uname -m)" in
    arm64)  TC_GO_ARCH=arm64; TC_RUST_HOST=aarch64-apple-darwin
            GO_SHA256=5b26c0b6f308240fca2614fb02f622cfcc8c0cc3b69c78bba4845489a4590259
            RUSTUP_SHA256=20ef5516c31b1ac2290084199ba77dbbcaa1406c45c1d978ca68558ef5964ef5 ;;
    x86_64) TC_GO_ARCH=amd64; TC_RUST_HOST=x86_64-apple-darwin
            GO_SHA256=b09087a67d5792a8b0fcbf74212d62560c94ac8a8fd750ff920d8cb5f1e20118
            RUSTUP_SHA256=9c331076f62b4d0edeae63d9d1c9442d5fe39b37b05025ec8d41c5ed35486496 ;;
    *) echo "Unsupported Mac architecture: $(uname -m)" >&2; exit 1 ;;
esac
TC="$ZKAPI_HOME/toolchains"

fetch_checked() { # url sha256 dest: download url to dest unless it is already there with that digest
    if [ -f "$3" ] && echo "$2  $3" | shasum -a 256 -c --status; then return 0; fi
    curl -fsSL --retry 3 -o "$3.part" "$1"
    echo "$2  $3.part" | shasum -a 256 -c --status || { rm -f "$3.part"; echo "Digest of $1 does not match; deleted the download." >&2; exit 1; }
    mv "$3.part" "$3"
}

own_toolchains() {
    [ "$(uname -s)" = Darwin ] || { echo "own_toolchains is for macOS only." >&2; exit 1; }
    need curl shasum tar
    export GOROOT="$TC/go" GOPATH="$TC/gopath" GOCACHE="$TC/go-build" GOTOOLCHAIN=local
    export RUSTUP_HOME="$TC/rustup" CARGO_HOME="$TC/cargo"
    export PATH="$CARGO_HOME/bin:$GOROOT/bin:$PATH"   # ours first, for this script only
    mkdir -p "$TC/downloads"
    if [ "$("$GOROOT/bin/go" env GOVERSION 2>/dev/null || true)" != "go$GO_VERSION" ]; then
        echo "toolchain: Go $GO_VERSION into $GOROOT..."
        local tgz="$TC/downloads/go$GO_VERSION.darwin-$TC_GO_ARCH.tar.gz"
        fetch_checked "https://go.dev/dl/go$GO_VERSION.darwin-$TC_GO_ARCH.tar.gz" "$GO_SHA256" "$tgz"
        rm -rf "$GOROOT"; tar -xzf "$tgz" -C "$TC"
    fi
    echo "toolchain: $(command -v go) ($(go env GOVERSION))"
    [ "${2:-}" = rust ] || return 0
    if [ ! -x "$CARGO_HOME/bin/rustup" ]; then
        echo "toolchain: rustup $RUSTUP_VERSION into $CARGO_HOME (your ~/.cargo and ~/.rustup are not touched)..."
        local init="$TC/downloads/rustup-init-$RUSTUP_VERSION"
        fetch_checked "https://static.rust-lang.org/rustup/archive/$RUSTUP_VERSION/$TC_RUST_HOST/rustup-init" "$RUSTUP_SHA256" "$init"
        chmod +x "$init"
        "$init" -y --quiet --no-modify-path --profile minimal --default-toolchain none
    fi
}
