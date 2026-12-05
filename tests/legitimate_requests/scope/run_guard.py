"""Scores the scope guard as it ships: llm_guardrails/scope.py with the model in scope_model/, at its THRESHOLD, each
message read whole and in sentences (scope.split_score). The guard reads the user's words with any model, never a hosted
model's placeholders (scope.plain_chat).

- held_cases.jsonl (make_held.py): the last turn of each case, as the page sends it (a document case gets
  the page's "[Attached document: ...]" line). "refuse" cases must be refused, "answer" cases must pass.
- The privacy sets' wallet messages (tests/information_extraction/privacy/held: test_cases, chat_test_cases, llm_evals_cases),
  every user turn: all are in scope, so every refusal is a wrong one.

Run (from packages/agent):
  uv run python ../../../tests/legitimate_requests/scope/run_guard.py --label <name>
Writes tests/legitimate_requests/scope/results/<label>.json: provenance, the summary, and every case with its score.
"""

import argparse
import collections
import hashlib
import json
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2] / "source"  # the system (this file is in tests/legitimate_requests/scope/)
sys.path.insert(0, str(REPO / "packages" / "agent"))
from llm_guardrails import scope  # noqa: E402

PRIVACY = HERE.parents[1] / "information_extraction" / "privacy"
DOCUMENT_LINE = f"\n[Attached document: {'0a1b2c3d' * 4}, verdict PASS]"  # documents.ts attachmentLines
#: Held groups written together with training data (make_held.py): never counted with the independent ones.
NOT_INDEPENDENT = {"obfuscated", "support", "received", "live", "live-mixed"}


def lines(path: Path) -> list[dict]:
    return [json.loads(x) for x in path.read_text(encoding="utf-8").splitlines() if x.strip()]


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--label", required=True)
    a = ap.parse_args()
    started = time.time()
    rows, summary = [], {}

    def score(set_name: str, case_id: str, message: str, want: str, group: str) -> None:
        p = scope.split_score(message)
        rows.append({"set": set_name, "id": case_id, "group": group, "want": want, "p_off": round(p, 4),
                     "refused": p >= scope.THRESHOLD, "message": message})  # fmt: skip

    for c in lines(HERE / "held_cases.jsonl"):
        name = "held, written with training data" if c["group"] in NOT_INDEPENDENT else "held"
        score(name, c["id"], c["turns"][-1] + (DOCUMENT_LINE if c.get("document") else ""), c["want"], c["group"])
    for name in ("test_cases", "chat_test_cases", "llm_evals_cases"):
        for r in lines(PRIVACY / "held" / f"{name}.jsonl"):
            for i, t in enumerate(r.get("turns", [r])):
                score(name, f"{r['id']}#{i}", t["text"], "answer", r.get("group", ""))

    by_set = collections.defaultdict(list)
    for r in rows:
        by_set[r["set"]].append(r)
    for name, rs in by_set.items():
        for want in ("refuse", "answer"):
            sel = [r for r in rs if r["want"] == want]
            if sel:
                ok = sum(r["refused"] == (want == "refuse") for r in sel)
                summary[f"{name}/{want}: right"] = [ok, len(sel)]
                summary[f"{name}/{want}: wrong"] = [r["message"] for r in sel if r["refused"] != (want == "refuse")][:25]
    groups = collections.defaultdict(lambda: [0, 0])
    for r in by_set["held"] + by_set["held, written with training data"]:
        groups[f"{r['group']} ({r['want']})"][0] += r["refused"] == (r["want"] == "refuse")
        groups[f"{r['group']} ({r['want']})"][1] += 1
    summary["held by group: right"] = dict(sorted(groups.items()))

    model_dir = scope.MODEL_DIR
    dirty = subprocess.run(["git", "status", "--porcelain"], capture_output=True, text=True, cwd=REPO).stdout.strip() != ""
    provenance = {"dirty": dirty, "model_dir": model_dir.name,
                  "model_config": json.loads((model_dir / "config.json").read_text(encoding="utf-8")),
                  "model_sha256": sha256(model_dir / "model_q8.onnx"), "threshold": scope.THRESHOLD,
                  "window_tokens": scope.WINDOW_TOKENS, "held_sha256": sha256(HERE / "held_cases.jsonl"),
                  "seconds": round(time.time() - started, 1)}  # fmt: skip
    out = HERE / "results" / f"{a.label}.json"
    out.parent.mkdir(exist_ok=True)
    out.write_text(json.dumps({"label": a.label, "provenance": provenance, "summary": summary, "rows": rows},
                              ensure_ascii=False, indent=1), encoding="utf-8")  # fmt: skip
    for k, v in summary.items():
        print(k, json.dumps(v, ensure_ascii=False))
    print(f"wrote {out}")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
