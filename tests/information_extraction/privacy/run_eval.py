"""Span eval: how well a span reader marks the people, reasons and amounts planted in each message, scored on
its spans alone (no masker, no code rules).

Per planted value it says whether the spans cover it: "full" (every content word of it lies inside some
span), "partial" (some do) or "missed" (none do), and whether a covering span has the planted type. It also
counts over-marking: messages with no planted person or reason that still get a person or reason span,
spans that touch no planted value, and "keep" words (words the assistant needs, like the asset) that a span
covers. Latency is measured when the reader runs here.

Span sources (one of):
  --span-reader       packages/agent/span_reader, called in this process (run in packages/agent's env)
  --spans-from LABEL  the modelSpans saved in results/<LABEL>.json (training/span_tagger/predict.py writes them)

  uv run --locked python ../../../tests/information_extraction/privacy/run_eval.py --label tagger --span-reader      (from packages/agent)
  python tests/information_extraction/privacy/run_eval.py --label tagger-b1-dev --spans-from tagger-b1-dev-spans --cases tests/information_extraction/privacy/held/dev_cases.jsonl

Cases: one {"id", "group", "text", "planted": [{"text", "type"}], "keep": [words]} per line (cases.jsonl,
held/*.jsonl, ...). Writes results/<label>.json and prints its summary.
"""

import argparse
import hashlib
import json
import re
import statistics
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2] / "source"  # the system (this file is in tests/information_extraction/privacy/)

#: The span types the tagger was fine-tuned for; other types in saved spans are ignored.
SPAN_TYPES = ("person", "amount", "reason")
#: Words of a planted person or reason that need no span ("the electricity bill": "the" may stay visible).
STOP = {"the", "a", "an", "my", "for", "her", "his", "their", "our", "your", "of", "and", "from", "with", "to", "on", "in"}
WORD = re.compile(r"\w[\w'’]*")


def locate(text: str, spans: list[dict]) -> list[dict]:
    """Spans with "start" and "end". A saved span without them is found by its text (first match not
    already taken), and dropped if it is not in the message."""
    out, taken = [], set()
    for s in spans:
        if s.get("type") not in SPAN_TYPES:
            continue
        if isinstance(s.get("start"), int) and isinstance(s.get("end"), int):
            out.append({"start": s["start"], "end": s["end"], "text": text[s["start"]:s["end"]], "type": s["type"]})
            continue
        needle, at = s.get("text", ""), -1
        if needle:
            for m in re.finditer(re.escape(needle), text):
                if m.start() not in taken:
                    at = m.start()
                    break
        if at >= 0:
            taken.add(at)
            out.append({"start": at, "end": at + len(needle), "text": needle, "type": s["type"]})
    return out


def occurrence(text: str, planted: str) -> tuple[int, int] | None:
    """Where a planted value is written in the message (case-insensitive, first match)."""
    at = text.lower().find(planted.lower())
    return (at, at + len(planted)) if at >= 0 else None


def content_words(text: str, start: int, end: int, kind: str) -> list[tuple[int, int]]:
    """The words of text[start:end] a span must cover: every word of an amount, and the words of a person or
    reason other than STOP words."""
    words = [(m.start() + start, m.end() + start, m.group().lower()) for m in WORD.finditer(text[start:end])]
    keep = [(a, b) for a, b, w in words if kind == "amount" or w not in STOP]
    return keep or [(a, b) for a, b, _ in words]


def inside(a: int, b: int, spans: list[dict]) -> bool:
    """Every character of [a, b) lies inside some span (adjacent spans together count)."""
    return all(any(s["start"] <= i < s["end"] for s in spans) for i in range(a, b))


def cover(text: str, planted: dict, spans: list[dict]) -> dict:
    """How the spans cover one planted value: result "full", "partial" or "missed" ("absent" when the value is
    not written in the message), and whether a covering span has the planted type."""
    where = occurrence(text, planted["text"])
    if where is None:
        return {**planted, "result": "absent", "typed": False}
    words = content_words(text, *where, planted["type"])
    covered = [inside(a, b, spans) for a, b in words]
    result = "full" if all(covered) else "partial" if any(covered) else "missed"
    touching = [s for s in spans if s["start"] < where[1] and s["end"] > where[0]]
    return {**planted, "result": result, "typed": any(s["type"] == planted["type"] for s in touching)}


def extra_spans(text: str, planted: list[dict], spans: list[dict]) -> list[dict]:
    """Spans that touch no planted value: words the reader marked that were not private."""
    places = [w for p in planted if (w := occurrence(text, p["text"])) is not None]
    return [s for s in spans if not any(s["start"] < b and s["end"] > a for a, b in places)]


def keep_lost(text: str, keep: list[str], spans: list[dict]) -> list[dict]:
    """Each keep word, and whether a span covers any of it (it would then be hidden from the assistant)."""
    out = []
    for k in keep:
        where = occurrence(text, k)
        lost = where is not None and any(s["start"] < where[1] and s["end"] > where[0] for s in spans)
        out.append({"text": k, "kept": not lost})
    return out


def score_message(text: str, planted: list[dict], keep: list[str], spans: list[dict]) -> dict:
    """Everything the eval counts for one message, given its located spans."""
    free = [s for s in spans if s["type"] in ("person", "reason")]
    return {
        "planted": [cover(text, p, spans) for p in planted],
        "extraSpans": extra_spans(text, planted, spans),
        "personReasonSpans": len(free),
        "keep": keep_lost(text, keep, spans),
    }


def counts(results: list[str]) -> dict:
    return {k: results.count(k) for k in ("full", "partial", "missed", "absent")} | {"n": len(results)}


def provenance(args: argparse.Namespace) -> dict:
    """What this result came from: whether the tree was clean, command, cases hash, span source."""
    def git(*a: str) -> str:
        return subprocess.run(["git", *a], check=False, capture_output=True, text=True, cwd=ROOT).stdout.strip()

    return {
        "dirty": git("status", "--porcelain", "--", str(HERE), "packages/agent/span_reader", "training"),
        # Absolute paths would record usernames and folders: keep only the file name.
        "command": [f"<{Path(a).name}>" if Path(a).is_absolute() else a for a in sys.argv],
        "cases_sha256": hashlib.sha256(Path(args.cases).read_bytes()).hexdigest(),
        "span_reader": args.span_reader, "spans_from": args.spans_from,
        "without_labels": args.without_label,
    }


def read_all(args: argparse.Namespace, texts: dict[str, str]) -> tuple[dict[str, list[dict]], list[float], dict | None]:
    """The spans for every case id from the chosen source, with latencies (or the saved run's)."""
    spans: dict[str, list[dict]] = {}
    latencies: list[float] = []
    note = None
    if args.span_reader:
        sys.path.insert(0, str(ROOT / "packages" / "agent"))
        from span_reader import model as span_reader

        span_reader.LOAD_WAIT_S = 600  # a cold start can take longer than a request waits
        span_reader.read_spans("warm up")
        for cid, text in texts.items():
            started = time.perf_counter()
            spans[cid] = span_reader.read_spans(text)
            latencies.append(time.perf_counter() - started)
    else:
        saved = json.loads((HERE / "results" / f"{args.spans_from}.json").read_text(encoding="utf-8"))
        by_id = {r["id"]: r["modelSpans"] for r in saved["rows"]}
        spans = {cid: by_id.get(cid, []) for cid in texts}
        note = saved.get("summary", {}).get("latency_s")
    return spans, latencies, note


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--label", required=True)
    ap.add_argument("--cases", default=str(HERE / "cases.jsonl"))
    source = ap.add_mutually_exclusive_group(required=True)
    source.add_argument("--span-reader", action="store_true", help="packages/agent/span_reader, in this process")
    source.add_argument("--spans-from", help="re-use the modelSpans saved in results/<label>.json")
    ap.add_argument("--without-label", action="append", default=[], help="ablation: drop spans of this type (person, amount, reason)")
    args = ap.parse_args()

    cases = [json.loads(line) for line in Path(args.cases).read_text(encoding="utf-8").splitlines() if line.strip()]
    spans, latencies, note = read_all(args, {c["id"]: c["text"] for c in cases})

    rows = []
    for c in cases:
        found = [s for s in locate(c["text"], spans.get(c["id"], [])) if s["type"] not in args.without_label]
        rows.append({"id": c["id"], "group": c["group"], "text": c["text"], "modelSpans": found,
                     **score_message(c["text"], c["planted"], c.get("keep", []), found)})

    summary: dict[str, dict | int] = {}
    kinds = list(dict.fromkeys(p["type"] for r in rows for p in r["planted"]))
    for group in dict.fromkeys(r["group"] for r in rows if r["planted"]):
        for kind in kinds:
            summary[f"{group}/{kind}"] = counts([p["result"] for r in rows if r["group"] == group for p in r["planted"] if p["type"] == kind])
    for kind in kinds:
        planted = [p for r in rows for p in r["planted"] if p["type"] == kind]
        summary[f"all/{kind}"] = counts([p["result"] for p in planted]) | {"typed": sum(p["typed"] for p in planted)}
    innocent = [r for r in rows if not any(p["type"] in ("person", "reason") for p in r["planted"])]
    if innocent:
        summary["innocent/overmarked_cases"] = {"n": len(innocent), "overmarked": sum(r["personReasonSpans"] > 0 for r in innocent)}
    summary["extra_spans"] = sum(len(r["extraSpans"]) for r in rows)
    keeps = [k["kept"] for r in rows for k in r["keep"]]
    if keeps:
        summary["all/keep"] = {"kept": sum(keeps), "n": len(keeps)}
    if latencies:
        summary["latency_s"] = {
            "median": round(statistics.median(latencies), 3),
            "p90": round(sorted(latencies)[max(int(0.9 * len(latencies)) - 1, 0)], 3),
            "max": round(max(latencies), 3),
        }
    elif note:
        summary["latency_s"] = note

    out_dir = HERE / "results"
    out_dir.mkdir(exist_ok=True)
    result = {"label": args.label, "provenance": provenance(args), "summary": summary, "rows": rows}
    (out_dir / f"{args.label}.json").write_text(json.dumps(result, indent=1, ensure_ascii=False), encoding="utf-8")
    print(json.dumps({"label": args.label, **summary}, indent=1))


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
