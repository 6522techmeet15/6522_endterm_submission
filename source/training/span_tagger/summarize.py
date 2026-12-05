"""One-screen summary of eval_all.sh results for one or more taggers, next to Haiku where scored.

  python training/span_tagger/summarize.py b1b2 b1b2-aug05
"""

import json
import sys
from pathlib import Path

RES = Path(__file__).resolve().parents[3] / "tests" / "information_extraction" / "privacy" / "results"


def single(label: str) -> str:
    p = RES / f"{label}.json"
    if not p.exists():
        return "-"
    rows = json.loads(p.read_text(encoding="utf-8"))["rows"]
    planted = [x for r in rows for x in r["planted"] if x["type"] in ("person", "reason")]
    missed = sum(x["result"] != "full" for x in planted)
    innocent = [r for r in rows if not any(x["type"] in ("person", "reason") for x in r["planted"])]
    over = sum(r["personReasonSpans"] > 0 for r in innocent)
    keeps = [k for r in rows for k in r["keep"]]
    lost = sum(not k["kept"] for k in keeps)
    return (f"not fully covered {missed}/{len(planted)}  " if planted else "") + \
        f"over-marked {over}/{len(innocent)} ({100 * over / max(len(innocent), 1):.1f}%)  keep lost {lost}/{len(keeps)}"


def chat(label: str) -> str:
    p = RES / f"chat-{label}.json"
    if not p.exists():
        return "-"
    s = json.loads(p.read_text(encoding="utf-8"))["summary"]
    return (f"innocent turns over-marked {s['innocent_overmarked']}/{s['innocent_turns']}  missed {s['missed']}+{s['partial']}p"
            f"/{s['planted']}  extra-people chats {s['extra_people_chats']}/{s['chats']}  keep lost {s['keep_lost']}/{s['keep']}")


def main() -> None:
    names = sys.argv[1:]
    for title, rows in (
        ("dev (150, stress test)", [("haiku", "haiku-dev")] + [(n, f"tagger-{n}-dev") for n in names]),
        ("llm_evals (1474 external)", [(n, f"tagger-{n}-llmevals") for n in names]),
    ):
        print(f"== {title}")
        for name, label in rows:
            print(f"  {name:14s} {single(label)}")
    print("== chats (70, multi-turn)")
    for name, label in [(n, f"tagger-{n}") for n in names]:
        print(f"  {name:14s} {chat(label)}")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
