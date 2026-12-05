"""Labels and tag parsing shared by train.py and predict.py; span decoding comes from the span reader.

The tagger keeps the base model's 27 BIO tags and adds AMOUNT and REASON. Our data owns the labels it
tags (person, amount, reason and the contact details); every other base label keeps the frozen base
model's own predictions as a soft target, so the fine-tuned model does not forget them.
"""

import re
import sys
from pathlib import Path

import numpy as np

# Span decoding is the running reader's own (packages/agent/span_reader/model.py), so evaluations decode as it does.
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "packages" / "agent"))
from span_reader.model import decode  # noqa: E402,F401  (train.py, predict.py and probe.py import it from here)

BASE_TYPES = ["PERSON", "PERSON_L2", "EMAIL", "PHONE", "ADDRESS", "ID_NUMBER", "FINANCIAL", "ORG", "USERNAME", "URL",
              "URL_L2", "DATE_OF_BIRTH", "SECRET"]
NEW_TYPES = ["AMOUNT", "REASON"]
TAG_TYPE = {"P": "PERSON", "A": "AMOUNT", "R": "REASON"}
EXTRA_TYPE = {"email": "EMAIL", "upi": "FINANCIAL", "phone": "PHONE", "url": "URL", "username": "USERNAME"}
#: Types our data labels completely: outside a tagged span, these are wrong.
OWNED = {"PERSON", "PERSON_L2", "AMOUNT", "REASON", "EMAIL", "PHONE", "URL", "USERNAME", "FINANCIAL"}

TAG = re.compile(r"\[([PARX]):([^\[\]]*)\]")


def labels(base_id2label: dict[int, str]) -> list[str]:
    """The base model's tags in its own order, then B-/I- for each new type."""
    out = [base_id2label[i] for i in range(len(base_id2label))]
    return out + [f"{p}-{t}" for t in NEW_TYPES for p in ("B", "I")]


def parse_tagged(tagged: str, spec: dict) -> tuple[str, list[tuple[int, int, str]]]:
    """The plain message and its labelled character spans [(start, end, TYPE)]."""
    extras = {x["text"]: EXTRA_TYPE[x["type"]] for x in spec.get("extras", [])}
    text, spans, pos = [], [], 0
    for m in TAG.finditer(tagged):
        text.append(tagged[pos:m.start()])
        start = sum(map(len, text))
        kind = TAG_TYPE.get(m.group(1)) or extras[m.group(2)]
        text.append(m.group(2))
        spans.append((start, start + len(m.group(2)), kind))
        pos = m.end()
    text.append(tagged[pos:])
    return "".join(text), spans


def token_targets(offsets: list[tuple[int, int]], spans: list[tuple[int, int, str]], base_probs: np.ndarray,
                  label_list: list[str]) -> np.ndarray:
    """Per-token target distribution: one-hot inside our spans, the base model's distribution elsewhere with
    the probability of every type we own moved to O. Special tokens (empty offsets) get an all-zero row."""
    index = {l: i for i, l in enumerate(label_list)}
    owned_cols = [i for i, l in enumerate(label_list) if l != "O" and l[2:] in OWNED]
    out = np.zeros((len(offsets), len(label_list)), dtype=np.float32)
    for t, (a, b) in enumerate(offsets):
        if b <= a:
            continue
        hit = next((s for s in spans if a < s[1] and b > s[0]), None)
        if hit:
            first = not any(a2 < b2 and hit[0] <= a2 < a for a2, b2 in offsets[:t])
            out[t, index[("B-" if first else "I-") + hit[2]]] = 1.0
        else:
            row = np.zeros(len(label_list), dtype=np.float32)
            row[: base_probs.shape[1]] = base_probs[t]
            row[index["O"]] += row[owned_cols].sum()
            row[owned_cols] = 0.0
            out[t] = row
    return out
