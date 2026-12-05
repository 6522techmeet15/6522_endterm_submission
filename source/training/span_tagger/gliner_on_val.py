"""Scores the shipped GLiNER span reader against Haiku's tags on held-out generated messages.

A span counts as found when the reader returns a span of the same type that overlaps it (GLiNER's reasons are
grown by the rules, so exact boundaries rarely match); a reader span overlapping no tag of its type is a
false positive. Per-message results are appended to runs/eval/<ts>_<label>/rows.jsonl.

Run (from training/span_tagger, in the agent environment where GLiNER lives):
  uv run --locked --project ../../packages/agent python gliner_on_val.py --data data/b1 --seeds 108 --label gliner-on-b1val
"""

import argparse
import json
import subprocess
import sys
import time
from pathlib import Path

from check_out import problems
from tagger import parse_tagged

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "packages" / "agent"))
from span_reader import model as span_reader  # noqa: E402

OURS = {"PERSON": "person", "AMOUNT": "amount", "REASON": "reason"}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default="data/b1")
    ap.add_argument("--seeds", default="108")
    ap.add_argument("--label", required=True)
    args = ap.parse_args()
    run = HERE / "runs" / "eval" / f"{time.strftime('%Y%m%d-%H%M%S')}_{args.label}"
    run.mkdir(parents=True)
    commit = subprocess.run(["git", "rev-parse", "HEAD"], capture_output=True, text=True, cwd=HERE).stdout.strip()
    (run / "git.txt").write_text(f"commit {commit}\n", encoding="utf-8")
    (run / "command.txt").write_text(" ".join(sys.argv) + "\n", encoding="utf-8")
    counts = {t: {"gold": 0, "found": 0, "pred": 0, "false_pos": 0} for t in OURS.values()}
    span_reader.read_spans("warm up")
    with open(run / "rows.jsonl", "a", encoding="utf-8") as out:
        for seed in args.seeds.split(","):
            specs = {s["id"]: s for s in json.loads((HERE / args.data / f"specs_{seed}.json").read_text(encoding="utf-8"))}
            for item in json.loads((HERE / args.data / f"out_{seed}.json").read_text(encoding="utf-8"))["items"]:
                if problems(specs[item["id"]], item["tagged"]):
                    continue
                text, gold = parse_tagged(item["tagged"], specs[item["id"]])
                gold = [(a, b, OURS[k]) for a, b, k in gold if k in OURS]
                pred = []
                for s in span_reader.read_spans(text):  # [{"text", "type"}]: locate each in the message
                    i = text.find(s["text"])
                    if i >= 0:
                        pred.append((i, i + len(s["text"]), s["type"]))
                for t in counts:
                    g = [x for x in gold if x[2] == t]
                    p = [x for x in pred if x[2] == t]
                    counts[t]["gold"] += len(g)
                    counts[t]["pred"] += len(p)
                    counts[t]["found"] += sum(any(a < pb and b > pa for pa, pb, _ in p) for a, b, _ in g)
                    counts[t]["false_pos"] += sum(not any(a < gb and b > ga for ga, gb, _ in g) for a, b, _ in p)
                out.write(json.dumps({"id": item["id"], "text": text, "gold": gold, "pred": pred}, ensure_ascii=False) + "\n")
    for t, c in counts.items():
        c["recall"] = round(c["found"] / max(c["gold"], 1), 3)
        c["precision"] = round(1 - c["false_pos"] / max(c["pred"], 1), 3)
    (run / "summary.json").write_text(json.dumps(counts, indent=1), encoding="utf-8")
    print(json.dumps({"label": args.label, **counts}))


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
