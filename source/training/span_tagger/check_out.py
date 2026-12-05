"""Checks Haiku's tagged messages against the specs they were written from.

Run: python training/span_tagger/check_out.py [specs.json] [out.json]
(defaults: specs_pilot.json and pilot_out.json next to this file)

A row passes when its [P:], [A:] and [X:] tags are exactly the spec's persons, amounts and extras, its
reason is tagged as the spec asks (given text, one invented phrase, or none), every distractor appears
untagged and unchanged, and no stray square bracket is left. Prints each row and a summary; exits 1 if
any row fails.
"""

import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
TAG = re.compile(r"\[([PARX]):([^\[\]]*)\]")


def problems(spec: dict, tagged: str) -> list[str]:
    out = []
    rest = TAG.sub("", tagged)
    if "[" in rest or "]" in rest:
        out.append("stray bracket")
    tags = TAG.findall(tagged)
    got = {k: sorted(v for kk, v in tags if kk == k) for k in "PARX"}
    wanted = {"P": [p["text"] for p in spec["persons"]], "A": spec["amounts"],
              "X": [x["text"] for x in spec.get("extras", [])]}
    for k, want in wanted.items():
        if got[k] != sorted(want):
            out.append(f"{k}: tagged {got[k]}, spec {sorted(want)}")
    reason = spec["reason"]
    if reason is None and got["R"]:
        out.append(f"R: tagged {got['R']}, spec has no reason")
    elif reason in ("invent", "invent_clause") and len(got["R"]) != 1:
        out.append(f"R: invented reason should be tagged once, got {got['R']}")
    elif reason == "invent_short" and (len(got["R"]) != 1 or len(got["R"][0].split()) > 3):
        out.append(f"R: short invented reason should be one tag of at most 3 words, got {got['R']}")
    elif reason not in (None, "invent", "invent_short", "invent_clause") and got["R"] != [reason]:
        out.append(f"R: tagged {got['R']}, spec {reason!r}")
    if spec.get("glued"):
        for a in spec["amounts"]:
            if not re.search(rf"\[A:{re.escape(a)}\][A-Za-z]", tagged):
                out.append(f"amount {a!r} should be glued to its asset")
    plain = TAG.sub(lambda m: m.group(2), tagged).lower()
    out += [f"distractor missing: {d!r}" for d in spec["distractors"]
            if not re.search(rf"(?<!\w){re.escape(d.lower())}(?!\w)", plain)]
    return out


def main() -> int:
    specs_path = Path(sys.argv[1]) if len(sys.argv) > 1 else HERE / "specs_pilot.json"
    out_path = Path(sys.argv[2]) if len(sys.argv) > 2 else HERE / "pilot_out.json"
    specs = {s["id"]: s for s in json.loads(specs_path.read_text(encoding="utf-8"))}
    items = json.loads(out_path.read_text(encoding="utf-8"))["items"]
    failed = 0
    for item in items:
        spec = specs.get(item["id"])
        found = ["id not in specs"] if spec is None else problems(spec, item["tagged"])
        failed += bool(found)
        kind = f"{spec['kind']}/{spec['style']}" if spec else "?"
        print(f"{'BAD ' if found else 'OK  '}{item['id']} {kind} | {item['tagged']}")
        for p in found:
            print(f"      -> {p}")
    missing = set(specs) - {i["id"] for i in items}
    print(f"\n{len(items) - failed}/{len(items)} rows pass; {len(missing)} specs without a row")
    return 1 if failed or missing else 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.exit(main())
