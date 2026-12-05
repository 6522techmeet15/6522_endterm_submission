"""Multi-turn span eval: whole conversations, each turn read by the span reader, scored on its spans alone.

What it counts:
  - innocent turns over-marked: a turn with no planted person or reason that still gets a person or reason span;
  - planted people and reasons missed or only partly covered, turn by turn;
  - extra people: more distinct person-span texts in a chat than distinct people planted in it (a pronoun or a
    plain word read as a person);
  - keep words lost (words the assistant needs, like the asset or the pronoun that refers back) under a span.

Cases: chat_cases.jsonl, one {"id", "group", "turns": [{"text", "planted", "keep"}]} per line.

  python tests/information_extraction/privacy/run_chat_eval.py [--cases held/chat_test_cases.jsonl] flatten   # writes the *_turns.jsonl
  uv run --locked python ../../../tests/information_extraction/privacy/run_chat_eval.py score --label tagger --span-reader   (from packages/agent)
  python tests/information_extraction/privacy/run_chat_eval.py score --label tagger --spans-from <results label of chat_turns>
"""

import argparse
import hashlib
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from run_eval import ROOT, locate, score_message

CASES = HERE / "chat_cases.jsonl"


def turns_path(cases: Path) -> Path:
    """chat_cases.jsonl -> chat_turns.jsonl, held/chat_test_cases.jsonl -> held/chat_test_turns.jsonl."""
    return cases.with_name(cases.name.replace("_cases", "_turns"))


def load(path: Path) -> list[dict]:
    return [json.loads(l) for l in path.read_text(encoding="utf-8").splitlines() if l.strip()]


def flatten(cases: Path) -> None:
    """One eval case per turn ("C001-1"), for span readers that score messages one at a time."""
    rows = [{"id": f"{c['id']}-{i + 1}", "group": c["group"], "text": t["text"], "planted": t["planted"], "keep": t.get("keep", [])}
            for c in load(cases) for i, t in enumerate(c["turns"])]
    turns_path(cases).write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows), encoding="utf-8")
    print(f"wrote {len(rows)} turns to {turns_path(cases).name}")


def score(args: argparse.Namespace) -> None:
    cases = Path(args.cases)
    chats = load(cases)
    spans: dict[str, list[dict]] = {}
    if args.span_reader:
        sys.path.insert(0, str(ROOT / "packages" / "agent"))
        from span_reader import model as span_reader

        span_reader.LOAD_WAIT_S = 600  # a cold start can take longer than a request waits
        span_reader.read_spans("warm up")
        for c in chats:
            for i, t in enumerate(c["turns"]):
                previous = c["turns"][i - 1]["text"] if i else None  # the page's last typed message, read as context
                spans[f"{c['id']}-{i + 1}"] = span_reader.read_spans(t["text"], previous)
    else:
        saved = json.loads((HERE / "results" / f"{args.spans_from}.json").read_text(encoding="utf-8"))
        spans = {r["id"]: r["modelSpans"] for r in saved["rows"]}

    rows, tot = [], {"chats": len(chats), "turns": 0, "innocent_turns": 0, "innocent_overmarked": 0,
                     "planted": 0, "missed": 0, "partial": 0, "extra_people_chats": 0, "keep": 0, "keep_lost": 0}
    for c in chats:
        people, person_spans = set(), set()
        turn_rows = []
        for i, t in enumerate(c["turns"]):
            tot["turns"] += 1
            found = locate(t["text"], spans.get(f"{c['id']}-{i + 1}", []))
            scored = score_message(t["text"], t["planted"], t.get("keep", []), found)
            private = [p for p in scored["planted"] if p["type"] in ("person", "reason")]
            overmarked = not private and scored["personReasonSpans"] > 0
            if not private:
                tot["innocent_turns"] += 1
                tot["innocent_overmarked"] += overmarked
            for p in private:
                tot["planted"] += 1
                tot["missed"] += p["result"] == "missed"
                tot["partial"] += p["result"] == "partial"
            people |= {p["text"].lower() for p in t["planted"] if p["type"] == "person"}
            person_spans |= {s["text"].lower() for s in found if s["type"] == "person"}
            tot["keep"] += len(scored["keep"])
            tot["keep_lost"] += sum(not k["kept"] for k in scored["keep"])
            turn_rows.append({"text": t["text"], "modelSpans": found, **scored, "overmarked": overmarked})
        extra = len(person_spans) - len(people)
        tot["extra_people_chats"] += extra > 0
        rows.append({"id": c["id"], "group": c["group"], "extra_people": extra, "turns": turn_rows})
    prov = {"cases": str(cases), "cases_sha256": hashlib.sha256(cases.read_bytes()).hexdigest(), "span_reader": args.span_reader,
            "spans_from": args.spans_from}
    (HERE / "results").mkdir(exist_ok=True)
    (HERE / "results" / f"chat-{args.label}.json").write_text(json.dumps({"label": args.label, "provenance": prov, "summary": tot,
                                                                          "rows": rows}, indent=1, ensure_ascii=False), encoding="utf-8")
    print(json.dumps({"label": args.label, **tot}))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--cases", default=str(CASES), help="chat cases file (default chat_cases.jsonl)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("flatten")
    s = sub.add_parser("score")
    s.add_argument("--label", required=True)
    source = s.add_mutually_exclusive_group(required=True)
    source.add_argument("--span-reader", action="store_true", help="the shipped span reader (run in packages/agent's env)")
    source.add_argument("--spans-from", help="results/<label>.json with modelSpans for the ids in chat_turns.jsonl")
    args = ap.parse_args()
    flatten(Path(args.cases)) if args.cmd == "flatten" else score(args)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
