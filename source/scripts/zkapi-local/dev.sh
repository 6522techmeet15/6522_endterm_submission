#!/usr/bin/env bash
# Runs a command inside the zkapi-local:dev toolchain image (docker/Dockerfile), in $ZKAPI_HOME/zkapi.
#   ./dev.sh npm run test:e2e:v2
#   ZKAPI_DEV_NAME=zkapi-stack ./dev.sh ...   (a named container: docker stop zkapi-stack)
# As this user (files stay ours), caches under $ZKAPI_HOME/.cache on this disk, host network so services
# on 127.0.0.1 are reachable from ETHPS on the host. Local chain and test keys only.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"
need_linux_x86
[ -d "$ZKAPI_HOME/zkapi" ] || { echo "No zkAPI sources in $ZKAPI_HOME. Run ./setup.sh (or ./ethps zkapi setup) first." >&2; exit 1; }
mkdir -p "$ZKAPI_HOME/.cache/home"
tty=(-i); [ -t 0 ] && tty=(-it)
name=(); [ -n "${ZKAPI_DEV_NAME:-}" ] && name=(--name "$ZKAPI_DEV_NAME")
# ZKAPI_DEV_UPSTREAM=1: pass OPENROUTER_API_KEY / ZKAPI_LOCAL_UPSTREAM_MODEL from this shell (the stack only).
upstream=(); [ "${ZKAPI_DEV_UPSTREAM:-}" = 1 ] && upstream=(-e OPENROUTER_API_KEY -e ZKAPI_LOCAL_UPSTREAM_MODEL)
exec docker run --rm "${tty[@]}" "${name[@]}" "${upstream[@]}" --network host --user "$(id -u):$(id -g)" \
  -v "$ZKAPI_HOME:/work" -w /work/zkapi \
  -e HOME=/work/.cache/home \
  -e CARGO_HOME=/work/.cache/cargo \
  -e GOPATH=/work/.cache/go -e GOCACHE=/work/.cache/go-build -e GOMODCACHE=/work/.cache/go/pkg/mod \
  -e RUSTUP_TOOLCHAIN=1.99.1 \
  "$IMAGE" "$@"
