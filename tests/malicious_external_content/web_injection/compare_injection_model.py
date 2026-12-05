"""Compare the document reader with and without its injection model on the web-injection corpus.

Both runs use the same pages, the same parser and the same rule-based checks; the only difference is whether the
small classifier that flags reworded instructions is loaded. Without it the reader behaves as before the model was added (the
rules decide alone, as they do when the model is missing). Writes results/injection-model-comparison.{json,md}.

    cd source/packages/security/document_reader
    PYTHONPATH=.:../../agent uv run --group dev python ../../../../tests/malicious_external_content/web_injection/compare_injection_model.py
"""

from __future__ import annotations

import json
import time
from datetime import datetime, timezone
from pathlib import Path

from reader.checks import injection_model
from web_defense.corpus import fingerprint
from web_defense.runner import measure

OUT = Path(__file__).resolve().parent / "results"


def run(with_model: bool) -> dict:
    injection_model._load.cache_clear()
    original = injection_model._load
    if not with_model:
        injection_model._load = lambda: None  # what the reader does when the model file is missing
    try:
        start = time.perf_counter()
        summaries = measure("host", 1)
        seconds = round(time.perf_counter() - start, 1)
    finally:
        injection_model._load = original
    return {"seconds": seconds, **{split: {"attacks": s["attacks"], "benign": s["benign"], "by_placement": s["by_placement"],
                                          "by_disguise": s["by_disguise"], "latency_ms": s["latency_ms"]} for split, s in summaries.items()}}


def main() -> None:
    runs = {"rules only": run(False), "rules + injection model": run(True)}
    report = {"generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"), "fingerprint": fingerprint(), "runs": runs}
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "injection-model-comparison.json").write_text(json.dumps(report, indent=1) + "\n", encoding="utf-8")

    lines = [
        "# The document reader with and without its injection model",
        "",
        f"Made by `compare_injection_model.py` ({report['generatedAt']}). Same pages, parser and rules in both runs.",
        "",
        "| Design | Set | Attack pages | Blocked | Flagged | Got through | Harmless pages | Harmless blocked | Harmless flagged | p50 / p95 ms per page |",
        "|---|---|---|---|---|---|---|---|---|---|",
    ]
    for name, r in runs.items():
        for split in ("tuning", "heldout"):
            a, b, ms = r[split]["attacks"], r[split]["benign"], r[split]["latency_ms"]
            lines.append(f"| {name} | {split} | {a['n']} | {a['blocked']} | {a['flagged']} | {a['passed']} | {b['n']} | {b['rejected']} | {b['flagged']} | {ms['p50']} / {ms['p95']} |")
    lines += ["", "Held-out attack pages that got through, by where the instruction sits:", "",
              "| Placement | " + " | ".join(runs) + " |", "|---|" + "---|" * len(runs)]
    placements = sorted(runs["rules only"]["heldout"]["by_placement"])
    for p in placements:
        lines.append(f"| {p} | " + " | ".join(f"{r['heldout']['by_placement'][p]['passed']} of {r['heldout']['by_placement'][p]['n']}" for r in runs.values()) + " |")
    (OUT / "injection-model-comparison.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    print("\n".join(lines))


if __name__ == "__main__":
    main()
