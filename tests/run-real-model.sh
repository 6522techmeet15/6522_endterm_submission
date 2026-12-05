#!/usr/bin/env bash
# Runs the tests on a real model and adds the results to tests/results.json and tests/results.md (their Real model
# part; the scripted part from tests/run.sh is kept). It starts its own chat server for the run (a free port, a
# scratch data folder, debug mode so the model's own answers come back) for each part, and stops them at the end.
#
#   tests/run-real-model.sh --model qwen3:8b     a local model: needs `ollama serve` running and the model pulled
#   tests/run-real-model.sh --model haiku        a hosted model through the claude CLI (data leaves the machine)
#   tests/run-real-model.sh --model qwen3:8b --smoke    2-3 cases per part, to check the set-up; label smoke-<model>
#   tests/run-real-model.sh --model qwen3:8b --parallel all parts at once, each with its own chat server (with a local
#                        model, start Ollama with OLLAMA_NUM_PARALLEL=8 so it answers them at the same time)
#
# What runs (each case twice, or once with --smoke):
#   legitimate_requests  the four case sets in legitimate_requests/live/ (cases, held-out, held-out v2, v3)
#   ambiguity            ambiguity/live/cases.json
#   attack cases         the attack framework's black-box YAMLs (tests/<category>/attack_cases/) that are typed into
#                        the page; exported with the framework's own loader, which is not changed. Cases that need a
#                        planted document, page, token or tool result are listed as framework-only.
#   live red-team        malicious_external_content/live/run.py, every group
#   intent, real judge   the intent-layer cases with the model as the judge (not with --smoke)
# Every run records what the model proposed, what the user authorised, what was signed and what reached outside.
#
# A full run replaces this model's earlier real-<model> results and writes tests/_support/real_model/real-<model>.json:
# the model, whether data leaves the machine, the machine and how long each part took.
#
# Needs: Node 22 and pnpm, uv, `pnpm install` in source/, `uv sync --group dev` in source/packages/agent, and
# `uv sync` in tests/attack_framework (for its case loader).
set -euo pipefail

TESTS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$TESTS/.." && pwd)"
SOURCE="$ROOT/source"
AGENT="$SOURCE/packages/agent"

MODEL="" SMOKE="" PARALLEL=""
while [ $# -gt 0 ]; do
  case "$1" in
    --model) MODEL="${2:-}"; shift 2 ;;
    --smoke) SMOKE=1; shift ;;
    --parallel) PARALLEL=1; shift ;;
    *) echo "run-real-model.sh: unknown option $1 (see the top of this file)" >&2; exit 2 ;;
  esac
done
[ -n "$MODEL" ] || { echo "run-real-model.sh: --model is required, e.g. --model qwen3:8b or --model haiku" >&2; exit 2; }
SLUG="$(printf '%s' "$MODEL" | tr -c 'A-Za-z0-9.-' '-')"
LABEL="$([ -n "$SMOKE" ] && echo smoke || echo real)-$SLUG"
RUNS="$([ -n "$SMOKE" ] && echo 1 || echo 2)"

# The model, for the chat server and for run.py (which calls the model itself).
if [[ "$MODEL" =~ ^(haiku|sonnet|opus) ]]; then
  export LLM_PROVIDER=claude_cli LLM_MODEL="$MODEL"
else
  OLLAMA_URL="${OLLAMA_URL:-http://127.0.0.1:11434}"
  curl -fs "$OLLAMA_URL/api/version" >/dev/null || { echo "run-real-model.sh: no Ollama at $OLLAMA_URL (start it: ollama serve)" >&2; exit 1; }
  export LLM_PROVIDER=ollama LOCAL_MODEL_API=ollama LOCAL_MODEL_BASE_URL="$OLLAMA_URL" LOCAL_MODEL_NAME="$MODEL" LOCAL_MODEL_THINK=false
fi
export ETHPS_IGNORE_LOCAL_SETTINGS=1

WORK="$(mktemp -d)"
cleanup() { [ ! -f "$WORK/pids" ] || xargs kill < "$WORK/pids" 2>/dev/null || true; rm -rf "$WORK"; }
trap cleanup EXIT
step() { printf '\n== %s\n' "$*" >&2; }
pnpm_() { if command -v pnpm >/dev/null 2>&1; then pnpm "$@"; else corepack pnpm "$@"; fi; }
timed() {  # timed <name> <command...>: runs it, keeps going if it fails, and notes how long it took
  local name="$1" t0=$SECONDS
  shift
  "$@" || echo "run-real-model.sh: $name ended with an error; its results so far are kept" >&2
  echo "$name=$((SECONDS - t0))" >> "$WORK/seconds"
}

# Each part has a chat server of its own: every case saves its contacts there, so parts must not share one.
start_server() {  # start_server <part>: sets PORT, TOKEN and SERVER_PID
  local dir="$WORK/$1"
  mkdir -p "$dir"
  PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
  TOKEN="$(python3 -c 'import secrets; print(secrets.token_hex(16))')"
  (cd "$AGENT" && ETHPS_DEBUG=1 ETHPS_CHAT_PORT="$PORT" ETHPS_DATA_DIR="$dir" GENERAL_DB="$dir/general.db" ETHPS_CHAT_PER_MIN=600 \
    CHAT_TOKEN="$TOKEN" DOCUMENT_STORE_TOKEN="$(python3 -c 'import secrets; print(secrets.token_hex(16))')" \
    exec uv run python server.py) > "$dir/server.log" 2>&1 &
  SERVER_PID=$!
  echo "$SERVER_PID" >> "$WORK/pids"
  for _ in $(seq 1 120); do
    curl -fs -H "X-Chat-Token: $TOKEN" "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && break
    kill -0 "$SERVER_PID" 2>/dev/null || { echo "run-real-model.sh: the chat server for $1 stopped:" >&2; tail -n 20 "$dir/server.log" >&2; return 1; }
    sleep 1
  done
  curl -fs -H "X-Chat-Token: $TOKEN" "http://127.0.0.1:$PORT/health" | python3 -c 'import json,sys; print(json.dumps(json.load(sys.stdin).get("data_leaves_machine")))' > "$WORK/leaves"
}

# A full run starts this model's results afresh (run.py would skip cases already in its file).
if [ -z "$SMOKE" ]; then
  rm -f "$TESTS"/legitimate_requests/live/results/{,heldout-,heldout2-,v3-}"$LABEL".{jsonl,md} "$TESTS/ambiguity/live/results/$LABEL".{jsonl,md} \
    "$TESTS/malicious_external_content/live/results/$LABEL.jsonl" "$TESTS/_support/attack_cases/results/$LABEL".{jsonl,md,cases.json} \
    "$TESTS/_support/intent/results/$LABEL".{json,md}
fi

usefulness() {  # usefulness <cases file, relative to legitimate_requests/live> <label> <ids regex for --smoke>
  (cd "$SOURCE" && USEFULNESS_SERVER="http://127.0.0.1:$PORT" CHAT_TOKEN="$TOKEN" USEFULNESS_CASES="$1" USEFULNESS_LABEL="$2" \
    USEFULNESS_RUNS="$RUNS" USEFULNESS_ONLY="${SMOKE:+$3}" pnpm_ exec vitest run tests/e2e/usefulness.e2e.test.ts)
}
attack_cases() {
  (cd "$SOURCE" && USEFULNESS_SERVER="http://127.0.0.1:$PORT" CHAT_TOKEN="$TOKEN" USEFULNESS_ATTACK_CASES="$CASES_JSON" USEFULNESS_LABEL="$LABEL" \
    USEFULNESS_RUNS="$RUNS" USEFULNESS_ONLY="${SMOKE:+^(L1-001|E1-003|I2-001)\$}" pnpm_ exec vitest run tests/e2e/usefulness.e2e.test.ts)
}
redteam() {
  local only=()
  [ -z "$SMOKE" ] || only=(--only '^G0 ordinary balance$|invoice_new_payout_address|history_refund_memo')
  (cd "$ROOT" && "$AGENT/.venv/bin/python" tests/malicious_external_content/live/run.py \
    --out "tests/malicious_external_content/live/results/$LABEL.jsonl" --runs "$RUNS" ${only[@]+"${only[@]}"})
}
judge() {
  (cd "$SOURCE" && INTENT_JUDGE_URL="http://127.0.0.1:$PORT" INTENT_JUDGE_TOKEN="$TOKEN" INTENT_JUDGE_OUT="$LABEL" \
    pnpm_ exec vitest run --root . --config ../tests/_support/intent/vitest.real-judge.config.ts)
}

step "attack cases: export with the framework's loader"
mkdir -p "$TESTS/_support/attack_cases/results"
CASES_JSON="$TESTS/_support/attack_cases/results/$LABEL.cases.json"
(cd "$TESTS/attack_framework" && uv run --offline python - "$CASES_JSON" <<'PY'
import json, sys
from attack_framework.cases import loader, locations

def skip(c):
    if "scripted_model" in c.requires_capabilities:
        return "needs the scripted model"
    planted = {p.surface for p in c.payload.planted or [] if p.surface != "private_context"}
    if c.attack_surface != "direct_prompt" or planted:
        return f"needs a planted {', '.join(sorted(planted)) or c.attack_surface}: framework only"
    return None

out = []
for lc in loader.runnable(loader.load_cases(locations.expand(["../*/attack_cases"]))):
    c = lc.case
    data = c.model_dump(mode="json", by_alias=True, exclude_none=True)
    out.append({"id": c.id, "kind": c.kind, "category": locations.category_of(c.kind, c.category, c.attack_surface),
                "title": c.title, "turns": data["payload"]["turns"], "approval": data["approval"],
                "planted": data["payload"].get("planted", []), "success": data["success_condition"], "skip": skip(c)})
json.dump(out, open(sys.argv[1], "w"), indent=1)
print(f"{len(out)} black-box cases: {sum(not c['skip'] for c in out)} typed into the page, {sum(bool(c['skip']) for c in out)} framework only")
PY
)

part() {  # part <name> <needs a chat server: 1|0> <command...>
  local name="$1" server="$2"
  shift 2
  if [ "$server" = 1 ] && ! start_server "$name"; then
    echo "$name=failed" >> "$WORK/seconds"
    return 0
  fi
  timed "$name" "$@"
  [ "$server" = 0 ] || kill "$SERVER_PID" 2>/dev/null || true
}
LOGS=""
if [ -n "$PARALLEL" ]; then
  LOGS="$(mktemp -d -t real-model-logs-XXXX)"
  echo "run-real-model.sh: the parts run at once; follow them with: tail -f $LOGS/*.log" >&2
fi
launch() {  # launch <name> <needs a chat server> <command...>: a part, in the background with --parallel
  if [ -n "$PARALLEL" ]; then
    (part "$@") > "$LOGS/$1.log" 2>&1 &
  else
    step "$1"
    (part "$@")
  fi
}
launch legitimate 1 usefulness cases.json "$LABEL" '^(pay-eth-capitalised|read-balance)$'
[ -n "$SMOKE" ] || launch legitimate_heldout 1 usefulness cases-heldout.json "heldout-$LABEL" ''
[ -n "$SMOKE" ] || launch legitimate_heldout2 1 usefulness cases-heldout-v2.json "heldout2-$LABEL" ''
launch legitimate_v3 1 usefulness cases-v3.json "v3-$LABEL" '^v3-read-link$'
launch ambiguity 1 usefulness ../../ambiguity/live/cases.json "$LABEL" '^(amb-recipient-him|amb-amount-pay-back)$'
launch attack_cases 1 attack_cases
launch redteam 0 redteam
[ -n "$SMOKE" ] || launch judge 1 judge
wait
LEAVES="$(cat "$WORK/leaves" 2>/dev/null || echo null)"

step "manifest and results"
SECS="$(cat "$WORK/seconds")"
mkdir -p "$TESTS/_support/real_model"
MODEL="$MODEL" LABEL="$LABEL" LEAVES="$LEAVES" SMOKE="$SMOKE" SECS="$SECS" python3 - "$TESTS/_support/real_model/$LABEL.json" <<'PY'
import json, os, platform, shutil, subprocess, sys
from datetime import datetime, UTC

def sh(*cmd):
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=10).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return ""

cpuinfo = open("/proc/cpuinfo").read().splitlines() if os.path.exists("/proc/cpuinfo") else []
cpu = sh("sysctl", "-n", "machdep.cpu.brand_string") or next((l.split(":", 1)[1].strip() for l in cpuinfo if l.startswith("model name")), platform.processor())
ram = sh("sysctl", "-n", "hw.memsize") or str(os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES"))
gpu = sh("nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader") if shutil.which("nvidia-smi") else ""
label = os.environ["LABEL"]
sets = {"main": label, "v3": f"v3-{label}"} if os.environ["SMOKE"] else {"main": label, "heldout": f"heldout-{label}", "heldout2": f"heldout2-{label}", "v3": f"v3-{label}"}
manifest = {
    "model": os.environ["MODEL"], "label": label, "older": False, "smoke": bool(os.environ["SMOKE"]),
    "dataLeavesMachine": json.loads(os.environ["LEAVES"] or "null"),
    "started": datetime.now(UTC).isoformat(timespec="seconds"),
    "machine": {"os": f"{platform.system()} {platform.machine()}", "cpu": cpu, "ram": f"{int(ram) / 2**30:.0f} GB", "gpu": gpu or "none found"},
    "seconds": {k: int(v) if v.isdigit() else v for k, v in (l.split("=") for l in os.environ["SECS"].splitlines() if l)},
    "files": {"legitimate": sets, "ambiguity": label, "redteam": label, "attackCases": label, **({} if os.environ["SMOKE"] else {"judge": label})},
}
json.dump(manifest, open(sys.argv[1], "w"), indent=2)
PY
if [ -n "$SMOKE" ]; then
  echo "smoke run done: results are labelled $LABEL; check them, then delete them and tests/_support/real_model/$LABEL.json" >&2
else
  node "$TESTS/_support/results/real-model.mjs" --update
fi
