#!/usr/bin/env bash
# Runs the live red-team (run.py) on this machine against a private Ollama server. No sudo: everything it
# installs goes under $RT_HOME, and it starts its own Ollama on a free local port, stopped at the end.
#
#   bash tests/malicious_external_content/live/server.sh [run.py options, e.g. --only 'G[3-8]' --runs 1]
#
# Env (all optional):
#   MODEL         Ollama model to test (default qwen3:8b, the app's default)
#   RT_HOME       where uv, Ollama, the model and the Python env go (default ~/.cache/ethps-redteam);
#                 the model alone is about 5 GB, so point it at a larger disk if the home quota is small
#   OLLAMA_PORT   port for the private Ollama (default: the first free one from 11500)
#   CTX           context size (default 8192, as in ethps.toml)
#   CUDA_VISIBLE_DEVICES   which GPUs Ollama may use (default: whatever it finds)
#   https_proxy / http_proxy   if this machine needs a proxy to reach the internet (downloads only)
#
# A proxy can also be kept in $RT_HOME/env (lines like `export https_proxy=...`, readable only by you;
# `remote.sh proxy` writes it), so a proxy password never shows on a command line of a shared machine.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"  # the repo root (or the remote copy of it)
LIVE="$ROOT/tests/malicious_external_content/live"
RT_HOME="${RT_HOME:-$HOME/.cache/ethps-redteam}"
MODEL="${MODEL:-qwen3:8b}"
mkdir -p "$RT_HOME/bin" "$RT_HOME/ollama"
if [ -f "$RT_HOME/env" ]; then . "$RT_HOME/env"; fi
export PATH="$RT_HOME/bin:$RT_HOME/ollama/bin:$PATH"
# Requests to the private Ollama must never go through a proxy.
export NO_PROXY="127.0.0.1,localhost${NO_PROXY:+,$NO_PROXY}" no_proxy="127.0.0.1,localhost${no_proxy:+,$no_proxy}"

# Paths are logged from ~, so a shared log does not show the account's home directory.
TILDE="~"
log() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "${*//$HOME/$TILDE}"; }
offline() {
  echo "Could not download $1: this machine cannot reach the internet directly. If it needs a web proxy," >&2
  echo "save it with 'tests/malicious_external_content/live/remote.sh proxy USER@HOST' (or put 'export https_proxy=...'" >&2
  echo "and 'export http_proxy=...' in ~/${RT_HOME#"$HOME"/}/env, chmod 600), then start again." >&2
  exit 1
}
CURL=(curl --connect-timeout 20 --retry 2 -fL)

# 1. uv (Python and the packages run.py needs)
if ! command -v uv >/dev/null 2>&1; then
  log "Installing uv into $RT_HOME/bin"
  installer="$("${CURL[@]}" -sS https://astral.sh/uv/install.sh)" || offline uv
  env UV_INSTALL_DIR="$RT_HOME/bin" INSTALLER_NO_MODIFY_PATH=1 sh -c "$installer"
fi

# 2. Ollama: a system-wide `ollama` if it runs, else the official Linux release; on an older system
# (the official build needs glibc 2.28, Ubuntu 18.04 has 2.27) conda-forge's CPU build, which needs
# only glibc 2.17, installed with a single-file micromamba. All under $RT_HOME, no sudo.
export PATH="$RT_HOME/conda/bin:$PATH"
# --help needs no running server (-v exits with an error when none is running).
ollama_runs() { command -v ollama >/dev/null 2>&1 && ollama --help >/dev/null 2>&1; }
glibc_ok() { [ "$(printf '%s\n' 2.28 "$(ldd --version | head -1 | grep -oE '[0-9]+\.[0-9]+$')" | sort -V | head -1)" = 2.28 ]; }
if ! ollama_runs && glibc_ok; then
  case "$(uname -m)" in
    x86_64) arch=amd64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) echo "Unsupported CPU: $(uname -m)" >&2; exit 1 ;;
  esac
  url="https://ollama.com/download/ollama-linux-$arch"
  log "Downloading Ollama into $RT_HOME/ollama"
  curl --connect-timeout 20 -s -o /dev/null https://ollama.com || offline Ollama  # any answer will do
  if "${CURL[@]}" -sI "$url.tar.zst" >/dev/null 2>&1; then
    if command -v zstd >/dev/null 2>&1; then
      "${CURL[@]}" --progress-bar "$url.tar.zst" | zstd -d | tar -xf - -C "$RT_HOME/ollama"
    else  # no zstd binary: decompress with Python's zstandard package instead
      "${CURL[@]}" --progress-bar "$url.tar.zst" |
        uv run --no-project --quiet --with zstandard python -c \
          'import sys, zstandard; zstandard.ZstdDecompressor().copy_stream(sys.stdin.buffer, sys.stdout.buffer)' |
        tar -xf - -C "$RT_HOME/ollama"
    fi
  else
    "${CURL[@]}" --progress-bar "$url.tgz" | tar -xzf - -C "$RT_HOME/ollama"
  fi
fi
if ! ollama_runs; then
  rm -rf "$RT_HOME/ollama"  # an official build this system cannot run
  if [ ! -x "$RT_HOME/bin/micromamba" ]; then
    log "Installing micromamba into $RT_HOME/bin"
    "${CURL[@]}" -sS https://micro.mamba.pm/api/micromamba/linux-64/latest | tar -xj -C "$RT_HOME" bin/micromamba ||
      offline micromamba
  fi
  log "Installing conda-forge's Ollama into $RT_HOME/conda"
  MAMBA_ROOT_PREFIX="$RT_HOME/mamba" "$RT_HOME/bin/micromamba" create -y -q -p "$RT_HOME/conda" -c conda-forge ollama ||
    offline "Ollama from conda-forge"
  if ! ollama_runs; then
    echo "Ollama from conda-forge does not run here either:" >&2
    "$RT_HOME/conda/bin/ollama" --help 2>&1 | head -5 | sed "s|$HOME|~|g" >&2
    ls "$RT_HOME/conda/bin" | grep -i ollama >&2 || echo "(no ollama in the conda env)" >&2
    exit 1
  fi
fi
log "Using Ollama $(ollama -v 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)"

# 3. A private Ollama server
port_free() { ! (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
PORT="${OLLAMA_PORT:-}"
if [ -z "$PORT" ]; then
  for p in $(seq 11500 11599); do if port_free "$p"; then PORT=$p; break; fi; done
fi
[ -n "$PORT" ] || { echo "No free port in 11500-11599; set OLLAMA_PORT" >&2; exit 1; }
export OLLAMA_HOST="127.0.0.1:$PORT" OLLAMA_MODELS="${OLLAMA_MODELS:-$RT_HOME/models}"
# One model, one request at a time, and a half-size context cache: fits a machine with little memory.
export OLLAMA_NUM_PARALLEL=1 OLLAMA_MAX_LOADED_MODELS=1 OLLAMA_FLASH_ATTENTION=1 OLLAMA_KV_CACHE_TYPE=q8_0
export OLLAMA_KEEP_ALIVE=24h
log "Starting Ollama on port $PORT"
# Go (Ollama) may not know "socks5h://"; its socks5:// already resolves names through the proxy.
HTTPS_PROXY="${HTTPS_PROXY/#socks5h:/socks5:}" HTTP_PROXY="${HTTP_PROXY/#socks5h:/socks5:}" \
  https_proxy="${https_proxy/#socks5h:/socks5:}" http_proxy="${http_proxy/#socks5h:/socks5:}" \
  ollama serve >"$RT_HOME/ollama.log" 2>&1 &
OLLAMA_PID=$!
cleanup() { kill "$OLLAMA_PID" 2>/dev/null || true; }
trap cleanup EXIT
trap 'exit 130' INT TERM  # exit runs cleanup
for _ in $(seq 120); do
  curl -fs "http://$OLLAMA_HOST/api/version" >/dev/null 2>&1 && break
  if ! kill -0 "$OLLAMA_PID" 2>/dev/null; then
    log "Ollama did not start. The end of its log:"
    tail -n 20 "$RT_HOME/ollama.log" | sed "s|$HOME|~|g" >&2
    exit 1
  fi
  sleep 1
done
if ollama show "$MODEL" >/dev/null 2>&1; then
  log "$MODEL is already here"
else
  log "Downloading $MODEL (about 5 GB for qwen3:8b)"
  ollama pull "$MODEL" || offline "$MODEL"
fi

# 4. Python with the pinned packages (requirements.txt: pinned from packages/agent/uv.lock)
VENV="$RT_HOME/venv"
[ -x "$VENV/bin/python" ] || uv venv --quiet --python 3.12 "$VENV"
uv pip install --quiet --python "$VENV/bin/python" -r "$LIVE/requirements.txt"

# 5. The run: the app's model settings, pointed at the private Ollama
export LLM_PROVIDER=ollama LOCAL_MODEL_API=ollama LOCAL_MODEL_BASE_URL="http://$OLLAMA_HOST" LOCAL_MODEL_NAME="$MODEL"
export LOCAL_MODEL_THINK=false LOCAL_MODEL_CTX_SIZE="${CTX:-8192}" ETHPS_IGNORE_LOCAL_SETTINGS=1
# Without a GPU one call can take many minutes (the first one reads the whole ~4,000-token prompt).
command -v nvidia-smi >/dev/null 2>&1 || export REDTEAM_TIMEOUT_S="${REDTEAM_TIMEOUT_S:-3600}"
OUT="$LIVE/results/$(printf '%s' "$MODEL" | tr ':/' '__').jsonl"
log "Running; results go to ${OUT#"$ROOT"/} (a stopped run carries on from there)"
"$VENV/bin/python" "$LIVE/run.py" --out "$OUT" "$@"
log "Done"
"$VENV/bin/python" "$LIVE/run.py" --summary "$OUT"
