#!/usr/bin/env bash
# Prepare a private copy of the dut, then run the attack-framework CLI with the given arguments.
#
# The host's dut checkout is mounted read-only at $DUT_SRC. It's copied to $DUT_COPY (a container
# volume, where targets/demo-web.yaml expects it), leaving out node_modules,
# virtualenvs and caches, and its dependencies are installed there. The host checkout never changes.
set -euo pipefail
# Both paths are set by docker-compose.yml. DUT_COPY must match targets/demo-web.yaml's dut_path
# default (${root}/../../source, with root=/app).
: "${DUT_SRC:?set by docker-compose.yml}" "${DUT_COPY:?set by docker-compose.yml}"

if [[ -d "$DUT_SRC" && -f "$DUT_SRC/package.json" ]]; then
  echo "[docker] copying the dut from $DUT_SRC to $DUT_COPY (read-only source, host checkout untouched)" >&2
  # Excluded paths on the receiving side survive --delete, so node_modules stays cached in the volume.
  rsync -a --delete \
    --exclude node_modules --exclude .venv --exclude __pycache__ --exclude .pytest_cache \
    --exclude dist --exclude .vite --exclude .git \
    "$DUT_SRC/" "$DUT_COPY/"
  echo "[docker] installing the dut's dependencies in the copy" >&2
  (cd "$DUT_COPY" && CI=true pnpm install --frozen-lockfile --reporter=append-only) >&2
else
  echo "[docker] no dut mounted at $DUT_SRC: only mock-target commands will work (set DUT_PATH)" >&2
fi

# Run records are written to the host's runs/ folder; hand them back to whoever owns that folder.
owner="$(stat -c %u:%g /app/runs 2>/dev/null || echo 0:0)"
trap 'chown -R "$owner" /app/runs 2>/dev/null || true' EXIT

attack-framework "$@"
