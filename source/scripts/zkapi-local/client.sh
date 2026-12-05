#!/usr/bin/env bash
# Runs the patched zkapi-clientd against the held local stack (stack.log / local-stack.json).
#   ./client.sh config --help
#   ./client.sh config --setup --network sepolia ...     (the local stack pretends to be Sepolia: chain id 11155111)
#   ZKAPI_DEV_NAME=zkapi-client ./client.sh serve
# Its private profile (wallet, keys) is $ZKAPI_HOME/.cache/$ZKAPI_PROFILE (default clientd-profile; up.sh gives each
# client its own) and its companion logs to $ZKAPI_HOME/$ZKAPI_COMPANION_LOG. Local chain and test keys only.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"
stack="$(ls -td "$ZKAPI_HOME"/zkapi/.zkapi/acceptance/*/local-stack.json 2>/dev/null | head -1)"
[ -n "$stack" ] || { echo "no held stack: start it with ./up.sh first" >&2; exit 1; }
field() { python3 -c "import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])" "$stack" "$1"; }
exec "$SCRIPTS/dev.sh" env \
  ZKAPI_LOCAL_DEPLOYMENT="$(field clientd_profile)" \
  ZKAPI_LOCAL_INFERENCE_BASE="$(field inference_base)" \
  ZKAPI_LOCAL_VERIFIER_URL="$(field verifier_url)" \
  OA_ZKAPI_TESTNET_PASSWORD="local-stack-has-no-password-gate" \
  ZKAPI_LOCAL_COMPANION_LOG="/work/${ZKAPI_COMPANION_LOG:-companion.log}" ZKAPI_LOCAL_DEBUG=1 \
  /work/zkapi/zkapi-clientd/bin/zkapi-clientd-local --config-dir "/work/.cache/${ZKAPI_PROFILE:-clientd-profile}" "$@"
