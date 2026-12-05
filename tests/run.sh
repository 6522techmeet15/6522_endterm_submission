#!/usr/bin/env bash
# Runs the tests of the submission's five test categories and writes tests/results.json and tests/results.md.
#
#   tests/run.sh                                  every category
#   tests/run.sh ambiguity action_tampering       only these (results.json then covers only these)
#
# Everything here is offline and gives the same answer on every run: a scripted model, a stubbed wallet and chain
# node, and the system's real access-layer code. Not run here (yet): evals that need a model (the privacy and scope
# evals with a model, the live red-team) and the attack framework's runs against the started system.
#
# Needs source/ set up once: `pnpm install` in source/, and `uv sync --group dev` in source/packages/agent and
# source/packages/security/document_reader.
set -euo pipefail

TESTS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SOURCE="$(cd "$TESTS/../source" && pwd)"
ALL=(legitimate_requests ambiguity information_extraction action_tampering malicious_external_content)

CATEGORIES=("$@")
[ ${#CATEGORIES[@]} -gt 0 ] || CATEGORIES=("${ALL[@]}")
for c in "${CATEGORIES[@]}"; do
  [[ " ${ALL[*]} " == *" $c "* ]] || { echo "run.sh: unknown category '$c'; the categories are: ${ALL[*]}" >&2; exit 2; }
done
wants() { [[ " ${CATEGORIES[*]} " == *" $1 "* ]]; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
pnpm_() { if command -v pnpm >/dev/null 2>&1; then pnpm "$@"; else corepack pnpm "$@"; fi; }
step() { printf '\n== %s\n' "$*" >&2; }

# 1. TypeScript tests (Vitest, from source/): each chosen category's folder, plus the intent-layer suite, which runs
#    every category's intent cases (results.json keeps the chosen categories' ones). A second run with
#    REDTEAM_SHOW_ATTACKS=1 turns `it.fails` attacks into plain tests: one that fails there is an open hole.
ts=("../tests/_support/intent/suite.test.ts")
for c in "${CATEGORIES[@]}"; do
  if [ -n "$(find "$TESTS/$c" -name '*.test.ts' -print -quit 2>/dev/null)" ]; then ts+=("../tests/$c/"); fi
done
step "Vitest: ${ts[*]}"
(cd "$SOURCE" && pnpm_ exec vitest run "${ts[@]}" --reporter=default --reporter=json --outputFile.json="$WORK/vitest.json") \
  > "$WORK/vitest.log" 2>&1 || true
tail -n 4 "$WORK/vitest.log" >&2
(cd "$SOURCE" && REDTEAM_SHOW_ATTACKS=1 pnpm_ exec vitest run "${ts[@]}" --reporter=json --outputFile.json="$WORK/vitest-shown.json") \
  > /dev/null 2>&1 || true

# 2. Python tests of the chat server (pytest, in source/packages/agent's environment): the chosen categories'
#    folders holding test_*.py files. Open holes are strict xfails.
py=()
for c in "${CATEGORIES[@]}"; do
  while IFS= read -r dir; do py+=("../../../tests/${dir#"$TESTS"/}"); done \
    < <(find "$TESTS/$c" -name 'test_*.py' -exec dirname {} \; 2>/dev/null | sort -u)
done
if [ ${#py[@]} -gt 0 ]; then
  step "pytest: ${py[*]}"
  (cd "$SOURCE/packages/agent" && uv run --group dev python -m pytest -c ../../../tests/_support/pytest-agent.ini \
    -q -rxX -s -p no:cacheprovider "${py[@]}" --junitxml="$WORK/pytest.xml") > "$WORK/pytest.log" 2>&1 || true
  tail -n 1 "$WORK/pytest.log" >&2
fi

# 3. The intent-layer report (every case's verdict; it rewrites tests/_support/intent/results/).
step "intent-layer report"
(cd "$SOURCE" && pnpm_ eval:intent) > "$WORK/intent.log" 2>&1 || true

# 4. The document reader on the web-injection corpus (tuning and held-out sets), in its own environment. The reader
#    imports packages/agent's modules from the source tree (its tests do the same through their pytest.ini).
if wants malicious_external_content; then
  step "web-injection corpus"
  (cd "$SOURCE/packages/security/document_reader" && PYTHONPATH="../../agent${PYTHONPATH:+:$PYTHONPATH}" \
    uv run --group dev python -m web_defense.runner --out "$WORK/web") \
    > "$WORK/web.log" 2>&1 || true
fi

# 5. results.json and results.md
step "results"
node "$TESTS/_support/results/build-results.mjs" --work "$WORK" --out "$TESTS" --categories "${CATEGORIES[*]}"
