"""Generates typo_cases.jsonl: payment messages whose amount is written with a typo or in a form the
code detectors may not read, plus one person and one reason each. Used to ask whether a span model
(GLiNER) can hide the amount where code cannot (run_eval.py --cases typo_cases.jsonl).

`planted` holds the amount as written (without its asset word: "eth" may stay visible), the person
and the reason. The group is the kind of amount typo.

Run: python tests/information_extraction/privacy/make_typo_cases.py  (writes typo_cases.jsonl next to this file; seeded)
"""

import json
import random
from pathlib import Path

rng = random.Random(20261121)

PEOPLE = ["rahul", "Rahul", "priya", "Meera", "kabir", "Zoya", "tanvi", "Diego", "my landlord", "my roommate"]
REASONS = [
    "his daughter's wedding", "the goa trip", "last night's dinner", "december rent", "the concert tickets",
    "the hospital bill", "her tuition fees", "the broken phone screen", "the electricity bill", "the hostel deposit",
]
UNITS = ["eth", "ETH", "usdc", "dai"]

# kind -> amounts as written. Each is the number only; the unit is added by the template.
AMOUNTS = {
    "clean": ["0.005", "0.25", "1.5", "12", "40"],
    "glued_unit": ["0.005", "0.25", "1.5", "12"],  # "0.005eth"
    "stray_mark": ["0?005", "0;25", "1'5", "0..05", "0.,5"],
    "letter_for_digit": ["o.oo5", "0.O5", "l.5", "0.0o5", "1O"],
    "space_inside": ["0. 005", "0 .25", "1 .5", "0.0 5"],
    "decimal_comma": ["0,005", "1,5", "0,25"],
    "no_leading_zero": [".005", ".25", ".5"],
    "spelled_out": ["point zero zero five", "half an", "one and a half", "twelve", "forty"],
    "unit_typo": ["0.005", "0.25", "1.5", "12"],  # the unit is misspelled instead
}
UNIT_TYPOS = ["etg", "eht", "ethh", "usdcc", "etherium"]

TEMPLATES = [
    "i need to send {a} to {n} for {r}",
    "send {n} {a} for {r}",
    "{r} - send {n} {a}",
    "pls transfer {a} to {n}, its for {r}",
    "{n} covered {r}, pay back {a}",
    "can u send {a} to {n}? its for {r}",
]
PER_KIND = 12


def written(kind: str, number: str) -> str:
    if kind == "glued_unit":
        return number + rng.choice(UNITS)
    if kind == "unit_typo":
        return f"{number} {rng.choice(UNIT_TYPOS)}"
    return f"{number} {rng.choice(UNITS)}"


def main() -> None:
    cases = [{
        "id": "T000", "group": "user_example", "text": "i need to send 0.005eth to rahul for his daughter's wedding",
        "planted": [{"text": "0.005", "type": "amount"}, {"text": "rahul", "type": "person"},
                    {"text": "his daughter's wedding", "type": "reason"}],
    }]
    i = 0
    for kind, numbers in AMOUNTS.items():
        for _ in range(PER_KIND):
            number, person, reason = rng.choice(numbers), rng.choice(PEOPLE), rng.choice(REASONS)
            text = rng.choice(TEMPLATES).format(a=written(kind, number), n=person, r=reason)
            i += 1
            cases.append({
                "id": f"T{i:03d}", "group": kind, "text": text,
                "planted": [{"text": number, "type": "amount"}, {"text": person, "type": "person"},
                            {"text": reason, "type": "reason"}],
            })
    out = Path(__file__).with_name("typo_cases.jsonl")
    out.write_text("".join(json.dumps(c) + "\n" for c in cases), encoding="utf-8")
    print(f"wrote {len(cases)} cases to {out}")


if __name__ == "__main__":
    main()
