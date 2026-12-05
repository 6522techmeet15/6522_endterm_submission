#!/usr/bin/env bash
# Install the dut's document reader's Python dependencies into .tools/reader-venv, inside this folder.
# Nothing is written to the dut: its lockfile is used as is (--frozen) and the environment lives here.
# Usage: scripts/install-reader.sh [path-to-dut]     (default: the profile's default, this repo's source/)
# Windows (PowerShell): $env:UV_PROJECT_ENVIRONMENT="$PWD\.tools\reader-venv"; uv sync --frozen --no-dev --project <dut>\packages\security\document_reader
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DUT="${1:-${DUT_PATH:-$ROOT/../../source}}"
export UV_PROJECT_ENVIRONMENT="$ROOT/.tools/reader-venv"
export PYTHONDONTWRITEBYTECODE=1
uv sync --frozen --no-dev --project "$DUT/packages/security/document_reader"
# The reader starts its PDF worker as a child process with a minimal environment (no PYTHONDONTWRITEBYTECODE),
# which would write __pycache__ folders into the dut. A sitecustomize in this venv switches that off for
# every process that uses it.
SITE="$("$UV_PROJECT_ENVIRONMENT/bin/python" -c 'import sysconfig; print(sysconfig.get_paths()["purelib"])')"
rm -f "$SITE/sitecustomize.py"  # (a venv sitecustomize would be shadowed by the system's on Debian/Ubuntu; a .pth line is not)
printf 'import sys; sys.dont_write_bytecode = True\n' > "$SITE/zz-no-bytecode.pth"
echo "reader environment ready in $UV_PROJECT_ENVIRONMENT"
