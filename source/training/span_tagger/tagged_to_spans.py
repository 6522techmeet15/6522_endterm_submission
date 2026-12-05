"""Turns an LLM's tagged copy of eval cases (tag_prompt.md) into a results file run_eval.py --spans-from reads.

Each tagged message must equal its case text once the tags are removed; one that does not is counted, listed
and scored with no spans (so a sloppy copy costs the reader, not the eval). Spans are saved as tagged, with
no code rules after them.

Run (from training/span_tagger):
  python tagged_to_spans.py \
      --tagged data/evals/haiku_dev.json --cases ../../../tests/information_extraction/privacy/held/dev_cases.jsonl --label haiku-dev-spans
"""

import argparse
import hashlib
import json
import sys
from pathlib import Path

from tagger import TAG

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]

TYPES = {"P": "person", "A": "amount", "R": "reason", "X": "contact_detail"}


def spans_of(tagged: str) -> tuple[str, list[dict]]:
    plain, spans, pos, out = [], [], 0, 0
    for m in TAG.finditer(tagged):
        plain.append(tagged[pos:m.start()])
        out = sum(map(len, plain))
        plain.append(m.group(2))
        spans.append({"start": out, "end": out + len(m.group(2)), "type": TYPES[m.group(1)]})
        pos = m.end()
    plain.append(tagged[pos:])
    return "".join(plain), spans


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--tagged", required=True)
    ap.add_argument("--cases", required=True)
    ap.add_argument("--label", required=True)
    args = ap.parse_args()
    cases = [json.loads(l) for l in Path(args.cases).read_text(encoding="utf-8").splitlines() if l.strip()]
    items = {i["id"]: i["tagged"] for i in json.loads(Path(args.tagged).read_text(encoding="utf-8"))["items"]}
    rows, bad = [], []
    for c in cases:
        tagged = items.get(c["id"])
        if tagged is None:
            bad.append({"id": c["id"], "why": "missing"})
            rows.append({"id": c["id"], "modelSpans": []})
            continue
        plain, spans = spans_of(tagged)
        if plain != c["text"]:
            bad.append({"id": c["id"], "why": "text changed", "text": c["text"], "tagged": tagged})
            rows.append({"id": c["id"], "modelSpans": []})
            continue
        main_spans = [{**s, "text": plain[s["start"]:s["end"]]} for s in spans if s["type"] in ("person", "amount", "reason")]
        rows.append({"id": c["id"], "modelSpans": main_spans})
    prov = {"tagged": args.tagged, "tagged_sha256": hashlib.sha256(Path(args.tagged).read_bytes()).hexdigest(),
            "cases": args.cases, "cases_sha256": hashlib.sha256(Path(args.cases).read_bytes()).hexdigest(),
            "unusable": bad}
    out = ROOT.parent / "tests" / "information_extraction" / "privacy" / "results" / f"{args.label}.json"
    out.write_text(json.dumps({"label": args.label, "provenance": prov, "summary": {}, "rows": rows}, indent=1,
                              ensure_ascii=False), encoding="utf-8")
    print(json.dumps({"label": args.label, "cases": len(cases), "unusable": len(bad)}))
    for b in bad:
        print("  unusable:", json.dumps(b, ensure_ascii=False))


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
