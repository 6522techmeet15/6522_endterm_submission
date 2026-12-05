#!/usr/bin/env bash
# Download Playwright's Chromium into .tools/ms-playwright (kept inside this folder, gitignored).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PLAYWRIGHT_BROWSERS_PATH="$ROOT/.tools/ms-playwright"
exec uv run --project "$ROOT" playwright install chromium
