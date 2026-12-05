#!/usr/bin/env bash
# Starts the whole local zkAPI setup, all on 127.0.0.1 (local chain, test keys only):
#   1. their stack on Anvil (chain id 11155111, mocks for OpenRouter, the OA org and the price feed)
#   2. a fresh patched zkapi-clientd profile per client, its deposit funded with anvil_setBalance. Each reuses
#      a key for ZKAPI_KEY_REUSE_WINDOW_S seconds, 60 by default (#298, zkapi.md); 0 gives a fresh key per call
#   3. zkapi-clientd serve on http://127.0.0.1:8797/v1
# ZKAPI_CLIENTS=3 also starts a client for routing (8798) and one for the intent judge (8799), each with its own
# profile and deposit: with Tor, one client per kind of call (#298). ZKAPI_RELAY_URL=tor://host:port runs every
# client in Tor mode (real Tor cannot reach this loopback stack; a SOCKS stand-in can).
# Run ./setup.sh once before. Logs (in $ZKAPI_HOME): stack.log, setup-tty*.log, serve*.log, companion*.log.
# Stop everything with ./down.sh. A stack that has run for hours answers 502 "billing quote is stale":
# run ./up.sh again (it starts a fresh one; the old test balance is gone).
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"
need_linux_x86
need docker python3 curl script
[ -d "$ZKAPI_HOME/zkapi" ] || { echo "No zkAPI sources in $ZKAPI_HOME. Run ./setup.sh (or ./ethps zkapi setup) first." >&2; exit 1; }
docker image inspect "$IMAGE" >/dev/null 2>&1 || { echo "The Docker image $IMAGE is missing. Run ./setup.sh image first." >&2; exit 1; }
[ -x "$ZKAPI_HOME/zkapi/zkapi-clientd/bin/zkapi-clientd-local" ] && [ -x "$ZKAPI_HOME/zkapi/target/acceptance/release/zkapi-walletd" ] \
    || { echo "zkAPI is not built yet. Run ./setup.sh build (or ./ethps zkapi setup) first." >&2; exit 1; }
REUSE="${ZKAPI_KEY_REUSE_WINDOW_S:-60}"
[[ "$REUSE" =~ ^[0-9]+$ ]] && [ "$REUSE" -le 300 ] || { echo "ZKAPI_KEY_REUSE_WINDOW_S must be 0 to 300 seconds, not $REUSE." >&2; exit 1; }
cd "$ZKAPI_HOME"
CLIENTS="${ZKAPI_CLIENTS:-1}"
case "$CLIENTS" in 1|3) ;; *) echo "ZKAPI_CLIENTS must be 1 or 3, not $CLIENTS." >&2; exit 1 ;; esac
# A string, not an array: an empty array under set -u aborts on bash before 4.4 (macOS's /bin/bash 3.2).
RELAY=""
[ -n "${ZKAPI_RELAY_URL:-}" ] && RELAY="--relay-url $ZKAPI_RELAY_URL"
WALLETD=/work/zkapi/target/acceptance/release/zkapi-walletd
SETUP_DIR=/work/zkapi/protocol/setup/v2-concession-dev

wait_for() { # file regex seconds
    for _ in $(seq 1 "$3"); do grep -a -q -E "$2" "$1" 2>/dev/null && return 0; sleep 1; done
    echo "timed out waiting for /$2/ in $1" >&2; tail -20 "$1" >&2; exit 1
}
plain() { sed 's/\x1b\[[0-9;?]*[a-zA-Z]//g' "$1" | tr '\r' '\n'; }

"$SCRIPTS/down.sh" >/dev/null 2>&1 || true
# Optional: real OpenRouter behind the local mock ($ZKAPI_HOME/.openrouter.env, see openrouter.env.example).
if [ -f .openrouter.env ]; then set -a; . ./.openrouter.env; set +a; echo "real OpenRouter forwarding: on (${ZKAPI_LOCAL_UPSTREAM_MODEL:-anthropic/claude-haiku-4.5})"; fi
echo "1/3 starting the local zkAPI stack..."
: > stack.log
ZKAPI_DEV_NAME=zkapi-stack ZKAPI_DEV_UPSTREAM=1 nohup "$SCRIPTS/dev.sh" node scripts/v2-acceptance.mjs --bin-dir target/acceptance/release --hold \
    > stack.log 2>&1 < /dev/null &
wait_for stack.log '^HOLD:|FAIL' 300
grep -q '^HOLD:' stack.log || { tail -20 stack.log; exit 1; }
stack=$(ls -td zkapi/.zkapi/acceptance/*/local-stack.json | head -1)
rpc=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['rpc_url'])" "$stack")

# name port: set up one client, with its own profile (.cache/clientd-profile<name>), container, logs and deposit.
# Its wallet companion listens on 127.0.0.1:8790 while it sets up, so the clients are set up one at a time.
setup_client() {
    local name="$1" port="127.0.0.1:$2" tag="${1:+-$1}"
    echo "2/3 setting up and funding the client wallet${1:+ for $1 calls}..."
    rm -rf ".cache/clientd-profile$tag"
    : > ".cache/setup$tag.in"; : > "setup-tty$tag.log"; : > "companion$tag.log"
    nohup sh -c "tail -f .cache/setup$tag.in | script -q -f -c \"ZKAPI_PROFILE=clientd-profile$tag ZKAPI_COMPANION_LOG=companion$tag.log ZKAPI_DEV_NAME=zkapi-setup$tag '$SCRIPTS/client.sh' config --setup --network sepolia \
        --listen $port --key-reuse-window-seconds $REUSE --web-search=false $RELAY \
        --zkapi-binary $WALLETD --proof-setup-dir $SETUP_DIR --usd 20\" setup-tty$tag.log" > /dev/null 2>&1 < /dev/null &
    wait_for "setup-tty$tag.log" 'Watching the receiving account' 120
    local address
    address=$(plain "setup-tty$tag.log" | grep -a -o -E 'receiving account [^ ]+ [^ ]+ [^ ]+ [^ ]+ at 0x[0-9a-fA-F]{40}|at 0x[0-9a-fA-F]{40}' | grep -o -E '0x[0-9a-fA-F]{40}' | head -1)
    echo "    funding $address with 1 local test ETH"
    curl -s -m 5 -X POST -H 'content-type: application/json' \
        --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"anvil_setBalance\",\"params\":[\"$address\",\"0xDE0B6B3A7640000\"]}" "$rpc" > /dev/null
    wait_for "setup-tty$tag.log" 'Press Enter to continue with this deposit' 120
    printf '\r' >> ".cache/setup$tag.in"
    wait_for "setup-tty$tag.log" 'Configuration ready|COMMAND_EXIT_CODE' 600
    plain "setup-tty$tag.log" | grep -a -E 'Private balance|Configuration ready' | tail -2
    grep -a -q 'Configuration ready' "setup-tty$tag.log" || { echo "setting up the ${1:-main} client failed: see $ZKAPI_HOME/setup-tty$tag.log" >&2; exit 1; }
    pkill -f "tail -f .cache/setup$tag.in" || true
    docker wait "zkapi-setup$tag" >/dev/null 2>&1 || true
}

# name companion-port: start one client's serve, its wallet companion on its own port so the clients run side by side.
serve_client() {
    local name="$1" tag="${1:+-$1}"
    python3 - ".cache/clientd-profile$tag/config.json" "http://127.0.0.1:$2" <<'PY'
import json, sys
path, url = sys.argv[1], sys.argv[2]
config = json.load(open(path))
config["zkapi"]["client_url"] = url
json.dump(config, open(path, "w"), indent=2)
PY
    listen=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['listen'])" ".cache/clientd-profile$tag/config.json")
    echo "3/3 starting zkapi-clientd serve${1:+ for $1 calls} on http://$listen/v1..."
    : > "serve$tag.log"
    ZKAPI_PROFILE="clientd-profile$tag" ZKAPI_COMPANION_LOG="companion$tag.log" ZKAPI_DEV_NAME="zkapi-client$tag" \
        nohup "$SCRIPTS/client.sh" serve > "serve$tag.log" 2>&1 < /dev/null &
    wait_for "serve$tag.log" 'Ready for inference|exit ' 120
}

setup_client "" 8797
if [ "$CLIENTS" = 3 ]; then
    setup_client route 8798
    setup_client judge 8799
fi
serve_client "" 8790
if [ "$CLIENTS" = 3 ]; then
    serve_client route 8791
    serve_client judge 8792
fi
model=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['model'])" "$stack")
echo "Ready: OpenAI-compatible API at http://127.0.0.1:8797/v1, model $model${RELAY:+, Tor mode (${ZKAPI_RELAY_URL:-})}"
echo "Provider stats (every key and charge): $(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['provider_url'])" "$stack")/local/stats"
echo "Point ETHPS at it: model.provider = \"zkapi\", model.model = \"$model\", model.zkapi.base_url = \"http://127.0.0.1:8797/v1\" (ethps.local.toml)."
if [ "$CLIENTS" = 3 ]; then
    echo "  and model.zkapi.route_base_url = \"http://127.0.0.1:8798/v1\", model.zkapi.judge_base_url = \"http://127.0.0.1:8799/v1\"."
fi
echo "Logs: $ZKAPI_HOME/serve*.log (the clients; UTC). ETHPS's own: ETHPS_DEBUG=1 writes .ethps-local/chat-server.log."
