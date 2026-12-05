#!/usr/bin/env bash
# Shared by the other scripts here (sourced, not run). Where things live:
#   SCRIPTS      this folder (committed)
#   ZKAPI_HOME   everything the stack writes: the zkAPI sources, build output, caches, the client's
#                wallet profile, logs and .openrouter.env. Default: .ethps-local/zkapi in the data
#                folder, which is gitignored. Override with ZKAPI_HOME=/some/folder.
# It is mounted at /work inside the Docker containers.
SCRIPTS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPTS/../.." && pwd)"
ZKAPI_HOME="${ZKAPI_HOME:-${ETHPS_DATA_DIR:-$REPO_ROOT}/.ethps-local/zkapi}"
IMAGE=zkapi-local:dev
export SCRIPTS REPO_ROOT ZKAPI_HOME IMAGE

need_linux_x86() { # the stack is built and tested only there (README.md, "Needs")
    if [ "$(uname -s)" != Linux ] || [ "$(uname -m)" != x86_64 ]; then
        echo "The local zkAPI test stack only runs on Linux x86-64 with Docker (this is $(uname -s) $(uname -m))." >&2
        echo "Its containers use the host's network (docker run --network host), which Docker Desktop does not provide by default, and setup downloads the Linux x86-64 Foundry build." >&2
        exit 1
    fi
}

need() { # command...: each must exist, or say which is missing
    for c in "$@"; do command -v "$c" >/dev/null 2>&1 || { echo "Missing program: $c. Install it, then run this again." >&2; exit 1; }; done
}
