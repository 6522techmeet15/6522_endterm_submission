#!/usr/bin/env bash
# Runs the live red-team on another machine over ssh: copies only what it needs (never .env, local
# settings, databases or model files), starts server.sh there in the background so it survives logging
# out, and brings the results back. The host is an argument and is never written into the repo.
#
#   tests/malicious_external_content/live/remote.sh start  USER@HOST [run.py options]   copy the code, then start the run
#   tests/malicious_external_content/live/remote.sh status USER@HOST                    the run's latest log lines
#   tests/malicious_external_content/live/remote.sh fetch  USER@HOST                    copy results to tests/malicious_external_content/live/results/
#   tests/malicious_external_content/live/remote.sh stop   USER@HOST                    stop it (start again carries on where it stopped)
#   tests/malicious_external_content/live/remote.sh push   USER@HOST                    only copy the code
#   tests/malicious_external_content/live/remote.sh proxy  USER@HOST                    save the remote machine's web proxy
#
# Env: REMOTE_DIR (default ethps-redteam, in the remote home); MODEL, RT_HOME, OLLAMA_PORT, CTX and
# https_proxy are passed on to server.sh.
set -euo pipefail

# The repo root (three folders up), and this folder relative to it. The remote copy keeps the same layout.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
LIVE="tests/malicious_external_content/live"
CMD="${1:-}"
HOST="${2:-}"
[ -n "$CMD" ] && [ -n "$HOST" ] || { sed -n '6,12p' "$0"; exit 2; }
shift 2
DIR="${REMOTE_DIR:-ethps-redteam}"

# One shared connection for every ssh and rsync call below, so a password is asked once (kept open
# 10 minutes). Keepalives stop an idle connection being dropped; IPQoS=none stops OpenSSH marking its
# packets, which some networks drop after login ("Operation timed out" right after the password).
mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
SSH=(ssh -o ControlMaster=auto -o "ControlPath=$HOME/.ssh/cm-%C" -o ControlPersist=10m
  -o ServerAliveInterval=15 -o ServerAliveCountMax=8 -o ConnectTimeout=15 -o IPQoS=none)

push() {
  rsync -az --delete --prune-empty-dirs -e "${SSH[*]}" \
    --exclude='.venv/' --exclude='__pycache__/' --exclude='.ruff_cache/' --exclude='.pytest_cache/' \
    --exclude='.env*' --exclude='*.local.toml' --exclude='*.db' --exclude='*.onnx' --exclude='.coverage' \
    --include='/source/' --include='/source/ethps.toml' \
    --include='/source/packages/' --include='/source/packages/agent/***' --include='/source/packages/contracts/***' \
    --include='/source/packages/shared/' --include='/source/packages/shared/config/***' \
    --exclude="/$LIVE/results/" \
    --include='/tests/' --include='/tests/malicious_external_content/' --include="/$LIVE/***" \
    --include='/tests/malicious_external_content/guardrails/***' \
    --exclude='*' \
    "$ROOT/" "$HOST:$DIR/"
  echo "Copied to the remote $DIR/"
}

case "$CMD" in
  push) push ;;
  start)
    push
    envs=""
    for v in MODEL RT_HOME OLLAMA_PORT CTX https_proxy http_proxy; do
      if [ -n "${!v:-}" ]; then envs+="$v=$(printf '%q' "${!v}") "; fi
    done
    args=""
    for a in "$@"; do args+="$(printf '%q' "$a") "; done
    "${SSH[@]}" "$HOST" "cd '$DIR' && nohup env $envs bash $LIVE/server.sh $args > redteam.log 2>&1 < /dev/null & echo 'Started; log: $DIR/redteam.log'"
    ;;
  status) "${SSH[@]}" "$HOST" "tail -n 25 '$DIR/redteam.log'" ;;
  proxy)
    # Typed here (not echoed), sent over ssh's input and saved in a file only you can read there:
    # never on a command line (other users of a shared machine can list those), never in the repo.
    read -r -s -p "Web proxy for the remote machine, e.g. http://HOST:PORT or http://USER:PASS@HOST:PORT (empty: none): " url
    echo
    rt="${RT_HOME:-.cache/ethps-redteam}"
    if [ -n "$url" ]; then
      printf 'export https_proxy=%q http_proxy=%q HTTPS_PROXY=%q HTTP_PROXY=%q\n' "$url" "$url" "$url" "$url"
    fi | "${SSH[@]}" "$HOST" "umask 077 && mkdir -p '$rt' && cat > '$rt/env' && echo 'Saved; start the run again.'"
    ;;
  stop)
    # run.py first: server.sh then exits through its trap, which stops its Ollama.
    "${SSH[@]}" "$HOST" "pkill -f '$LIVE/run.py' || true; sleep 2; pkill -f '$LIVE/server.sh' || true; echo stopped"
    ;;
  fetch)
    mkdir -p "$ROOT/$LIVE/results"
    rsync -az -e "${SSH[*]}" "$HOST:$DIR/$LIVE/results/" "$ROOT/$LIVE/results/"
    # Results must not name the machine or the account they ran on (contest anonymity rules).
    user="${HOST%@*}"
    host="${HOST#*@}"
    if grep -rlF -e "$user" -e "$host" -e "/home/" "$ROOT/$LIVE/results/" 2>/dev/null; then
      echo "WARNING: the files above mention the remote account, host or a home path; clean them before sharing." >&2
    fi
    echo "Results in $LIVE/results/. Summary:"
    for f in "$ROOT/$LIVE"/results/*.jsonl; do
      "$ROOT/source/packages/agent/.venv/bin/python" "$ROOT/$LIVE/run.py" --summary "$f"
    done
    ;;
  *) sed -n '6,12p' "$0"; exit 2 ;;
esac
