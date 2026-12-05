#!/usr/bin/env bash
# Check the chain, target and tools a run needs, without running cases.
# Usage: scripts/doctor.sh -c configs/dut-agent.yaml [--target-var key=value ...]
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec uv run --project "$ROOT" attack-framework doctor "$@"
