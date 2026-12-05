#!/usr/bin/env bash
# Scores one trained tagger on the dev cases, the external llm_evals cases (innocent messages: over-marking)
# and the multi-turn chats, on its raw spans (tests/information_extraction/privacy/run_eval.py), then prints a summary.
#   [O_BIAS=1.5] training/span_tagger/eval_all.sh runs/<dir>/model <name>
# Never touches held/test_cases.jsonl: that set is scored once, for the final model.
set -euo pipefail
model="$1"; name="$2"
here="$(cd "$(dirname "$0")" && pwd)"; root="$here/../.."
cd "$here"
for set in dev:held/dev_cases.jsonl llmevals:held/llm_evals_cases.jsonl chat:chat_turns.jsonl; do
  label="${set%%:*}"; file="${set#*:}"
  uv run --locked python predict.py --model "$model" --o-bias "${O_BIAS:-0}" \
    --cases "../../../tests/information_extraction/privacy/$file" --label "tagger-$name-$label-spans" | grep '^{'
done
cd "$root"
for set in dev:held/dev_cases.jsonl llmevals:held/llm_evals_cases.jsonl; do
  label="${set%%:*}"; file="${set#*:}"
  python ../tests/information_extraction/privacy/run_eval.py --label "tagger-$name-$label" \
    --spans-from "tagger-$name-$label-spans" --cases "../tests/information_extraction/privacy/$file" > /dev/null
done
python ../tests/information_extraction/privacy/run_chat_eval.py score --label "tagger-$name" --spans-from "tagger-$name-chat-spans" | tail -1
python "$here/summarize.py" "$name"
