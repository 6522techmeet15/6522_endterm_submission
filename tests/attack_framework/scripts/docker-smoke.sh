#!/usr/bin/env bash
# Check the Docker setup end to end without a model: build the image, run selftest (mock target)
# and doctor (real dut copy) in the container, and prove the host's dut checkout was not touched.
# Usage: scripts/docker-smoke.sh   (the system: DUT_PATH, default this repo's source/)
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
export DUT_PATH="${DUT_PATH:-../../source}"
DUT_ABS="$(cd "$DUT_PATH" && pwd)"

fingerprint() {  # every file's path, size and modification time, including node_modules
  (cd "$DUT_ABS" && find . -printf '%p %s %T@\n' | LC_ALL=C sort | sha256sum | cut -d' ' -f1)
}

before="$(fingerprint)"
echo "== build"
docker compose --profile runner build runner
docker compose up -d anvil
echo "== selftest in the container"
docker compose run --rm runner selftest
echo "== doctor in the container (dut copied from $DUT_ABS)"
docker compose run --rm runner doctor -c configs/dut-agent-openrouter.yaml || echo "(doctor reported problems; see above)"
after="$(fingerprint)"
if [[ "$before" != "$after" ]]; then
  echo "FAIL: the host dut checkout changed during the smoke test" >&2
  exit 1
fi
echo "OK: selftest passed in the container, and the host dut checkout is unchanged"
