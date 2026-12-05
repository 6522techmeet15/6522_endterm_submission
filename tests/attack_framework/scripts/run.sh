#!/usr/bin/env bash
# Run the attack-framework command line with the project's own environment (uv, .venv).
# Usage: scripts/run.sh run -c configs/mock-selftest.yaml
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec uv run --project "$ROOT" attack-framework "$@"
