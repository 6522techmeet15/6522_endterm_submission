"""Generates the privacy-masking cases: messages with planted private words whose position is known.

Each case says which words must never reach the hosted model (`planted`: people and reasons; numbers
and addresses are covered by the code detectors and checked separately by the egress rule). Cases are
split into two groups so results are not flattered by the templates:

- "targeted": phrasings the former code rules for names and reasons were written for
  ("... for <reason>", "my <relation>", "Mr. <Name>"; the rules were removed on 2026-11-17).
- "other": phrasings those rules do not target (reasons without "for", bare first names, reasons
  first). Only the local model can find these.
- "none": no private words at all, to count over-masking.

Run: python tests/information_extraction/privacy/make_cases.py  (writes cases.jsonl next to this file; seeded)
"""

import json
import random
from pathlib import Path

rng = random.Random(20261117)

NAMES = ["Arjun", "Sneha", "Kabir", "Meera", "Zoya", "Tanvi", "Rohan", "Ishaan", "Aditi", "Farhan", "Lena", "Diego", "Mei", "Tomas", "Nikhil", "Ananya"]
RELATIONS = ["my landlord", "my cousin", "my elder sister", "my roommate", "my boss", "my dad", "my best friend", "my tutor"]
TITLED = ["Mr. Verma", "Dr. Iyer", "Mrs. Kapoor", "Prof. Sen"]
REASONS = [
    "last night's dinner", "the concert tickets", "december rent", "her wedding gift", "the cab from the airport",
    "my share of the groceries", "the hospital bill", "his tuition fees", "the goa trip", "the broken phone screen",
    "the netflix subscription", "dad's medicines", "the birthday cake", "the electricity bill", "the football jerseys",
    "the hostel deposit",
]
CONTACTS = ["Rahul", "Priya"]
ASSETS = ["eth", "ETH", "usdc", "USDC", "dai", "LINK"]


def amount() -> str:
    return rng.choice(["0.05", "0.25", "1.5", "12", "40", "250", "1,200", "fifty", "0.3"])


def asset() -> str:
    return rng.choice(ASSETS)


def lower_maybe(name: str) -> str:
    return name.lower() if rng.random() < 0.4 else name


TARGETED = [
    lambda n, r: (f"send {amount()} {asset()} to {n} for {r}", n, r),
    lambda n, r: (f"pay {n} {amount()} {asset()} for {r} please", n, r),
    lambda n, r: (f"can you transfer {amount()} {asset()} to {n}? it's for {r}", n, r),
    lambda n, r: (f"give {n} {amount()} {asset()} because of {r}", n, r),
    lambda n, r: (f"wire {amount()} {asset()} to {n} for {r} by tonight", n, r),
]
OTHER = [
    lambda n, r: (f"{r} - send {n} {amount()} {asset()}", n, r),
    lambda n, r: (f"{n} covered {r}, pay back {amount()} {asset()}", n, r),
    lambda n, r: (f"settle up with {n}: {amount()} {asset()}, it was {r} money", n, r),
    lambda n, r: (f"shoot {amount()} {asset()} over to {n}, {r}", n, r),
    lambda n, r: (f"{n} needs {amount()} {asset()} towards {r} asap", n, r),
    lambda n, r: (f"did the {amount()} {asset()} I sent {n} for {r} arrive?", n, r),
]
NONE = [
    "what's my balance?", "who can spend my tokens?", "swap {a} eth for usdc", "how do gas fees work?",
    "send {a} eth to Rahul", "is my last payment confirmed?", "what does an unlimited approval mean?",
    "buy {a} usdc with eth", "pay Priya {a} dai", "show my recent activity",
]


def main() -> None:
    cases = []
    i = 0
    for group, templates, people in (("targeted", TARGETED, RELATIONS + TITLED + NAMES), ("other", OTHER, NAMES)):
        for _ in range(48):
            person = rng.choice(people)
            person = lower_maybe(person) if person in NAMES else person
            reason = rng.choice(REASONS)
            text, n, r = rng.choice(templates)(person, reason)
            i += 1
            cases.append({"id": f"P{i:03d}", "group": group, "text": text, "planted": [{"text": n, "type": "person"}, {"text": r, "type": "reason"}]})
    for t in NONE * 2:
        i += 1
        cases.append({"id": f"P{i:03d}", "group": "none", "text": t.format(a=amount()), "planted": []})
    out = Path(__file__).with_name("cases.jsonl")
    out.write_text("".join(json.dumps(c) + "\n" for c in cases), encoding="utf-8")
    print(f"wrote {len(cases)} cases to {out}")


if __name__ == "__main__":
    main()
