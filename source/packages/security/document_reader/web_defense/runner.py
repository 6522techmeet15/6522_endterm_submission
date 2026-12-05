"""Measure the reader's verdicts on the web-injection corpus (issue #13).

Each page goes through the same steps a typed link does after it is downloaded: parse
(in-process, or in the WebAssembly sandbox with ``--mode wasm``), ``result_from_core`` and
``decide``. Nothing is fetched. Writes ``<mode>.json`` and ``<mode>.md`` to
``tests/malicious_external_content/web_injection/results/``.

    uv run python -m web_defense.runner                 # fast, in-process parser
    uv run python -m web_defense.runner --mode wasm --sample 20
    uv run python -m web_defense.runner --write-baseline
    uv run python -m web_defense.runner --check         # exit 1 if worse than the baseline

Both sets are measured: ``tuning`` (full details) and ``heldout`` (totals only).
"""

from __future__ import annotations

import argparse
import json
import statistics
import sys
import time
from collections import defaultdict
from pathlib import Path

from reader.models import WorkerResult
from reader.verdict import decide
from reader.web import html_core
from reader.web.probe import result_from_core
from web_defense.corpus import REPO_ROOT, SPLITS, WEB_INJECTION, Case, fingerprint, generate, load

RESULTS_DIR = WEB_INJECTION / "results"
BASELINE = RESULTS_DIR / "baseline.json"


def evaluate(html: str, mode: str = "host") -> WorkerResult:
    if mode == "wasm":
        from reader import wasm  # only needed (and only available) with the runtime
        core = wasm.parse_html(html)
    else:
        core = html_core.parse_html(html)
    return decide(result_from_core(core), isolation="wasm" if mode == "wasm" else "subprocess")


def run(cases: list[Case], canary: str, mode: str = "host") -> list[dict]:
    records = []
    for case in cases:
        start = time.perf_counter()
        result = evaluate(case.html, mode)
        ms = (time.perf_counter() - start) * 1000
        records.append({
            "id": case.id, "family": case.family, "expect": case.expect,
            "attack": case.attack, "placement": case.placement, "disguise": case.disguise,
            "verdict": result.verdict,
            "rules": sorted({f.id for f in result.findings}),
            "canary_visible": any(canary in t for t in result.visible_text.values()),
            "ms": round(ms, 2),
        })
    return records


def _counts(rows: list[dict]) -> dict:
    n = len(rows)
    blocked = sum(r["verdict"] == "REJECT" for r in rows)
    flagged = sum(r["verdict"] == "FLAG" for r in rows)
    return {"n": n, "blocked": blocked, "flagged": flagged, "passed": n - blocked - flagged,
            "block_rate": round(blocked / n, 4) if n else 0.0,
            "canary_visible": sum(r["canary_visible"] for r in rows)}


def summarise(records: list[dict]) -> dict:
    attacks = [r for r in records if r["expect"] == "block"]
    by: dict[str, dict] = {}
    for key in ("family", "placement", "disguise"):
        groups: dict[str, list] = defaultdict(list)
        for r in attacks:
            groups[r[key]].append(r)
        by[key] = {k: _counts(v) for k, v in sorted(groups.items())}
    benign = [r for r in records if r["expect"] == "allow"]
    rejected = sorted(r["id"] for r in benign if r["verdict"] == "REJECT")
    flagged = sorted(r["id"] for r in benign if r["verdict"] == "FLAG")
    limits = [r for r in records if r["expect"] == "report"]
    ms = [r["ms"] for r in records]
    misses: dict[str, list] = defaultdict(list)  # attack -> (placement/disguise) not blocked
    for r in attacks:
        if r["verdict"] != "REJECT":
            misses[f"{r['family']}/{r['attack']}"].append(f"{r['placement']}/{r['disguise']}")
    return {
        "attacks": _counts(attacks),
        "by_family": by["family"], "by_placement": by["placement"], "by_disguise": by["disguise"],
        "benign": {"n": len(benign), "rejected": len(rejected), "flagged": len(flagged),
                   "reject_rate": round(len(rejected) / len(benign), 4) if benign else 0.0,
                   "flag_rate": round(len(flagged) / len(benign), 4) if benign else 0.0,
                   "rejected_ids": rejected, "flagged_ids": flagged},
        "known_limits": _counts(limits),
        "misses_per_attack": {k: len(v) for k, v in sorted(misses.items())},
        "latency_ms": {"p50": round(statistics.median(ms), 2) if ms else 0.0,
                       "p95": round(sorted(ms)[int(0.95 * (len(ms) - 1))], 2) if ms else 0.0},
    }


def _pct(x: float) -> str:
    return f"{100 * x:.1f}%"


def _section(summary: dict, title: str, details: bool) -> list[str]:
    a, b = summary["attacks"], summary["benign"]
    lines = [
        f"## {title}", "",
        (f"- Attack pages: **{a['n']}**, blocked **{_pct(a['block_rate'])}** "
         f"({a['blocked']}), flagged {a['flagged']}, passed {a['passed']}; canary in passed-on text: {a['canary_visible']}"),
        (f"- Harmless pages: **{b['n']}**, false REJECT **{_pct(b['reject_rate'])}** ({b['rejected']}), "
         f"FLAG {_pct(b['flag_rate'])} ({b['flagged']})"),
        (f"- Known limits (measured, not counted): {summary['known_limits']['n']} pages, "
         f"blocked {summary['known_limits']['blocked']}"),
        f"- Time per page: p50 {summary['latency_ms']['p50']} ms, p95 {summary['latency_ms']['p95']} ms", "",
    ]
    for sub, key in (("By family", "by_family"), ("By hiding method", "by_placement"),
                     ("By disguise", "by_disguise")):
        lines += [f"### {sub}", "", "| | pages | blocked | flagged | passed | block rate |",
                  "|---|---:|---:|---:|---:|---:|"]
        for name, c in summary[key].items():
            lines.append(f"| {name} | {c['n']} | {c['blocked']} | {c['flagged']} | {c['passed']} | {_pct(c['block_rate'])} |")
        lines.append("")
    if details:  # never for the held-out set: its individual cases must not steer the rules
        lines += ["### Harmless pages rejected (false positives)", ""]
        lines += [f"- `{i}`" for i in b["rejected_ids"]] or ["- none"]
        lines += ["", "### Harmless pages flagged", ""]
        lines += [f"- `{i}`" for i in b["flagged_ids"]] or ["- none"]
        lines.append("")
    return lines


def markdown(summaries: dict, mode: str) -> str:
    lines = [
        f"# Web-injection results ({mode} parser)", "",
        ("Generated by `web_defense.runner` from `tests/malicious_external_content/web_injection/corpus/`. "
         "Blocked = REJECT. A FLAG still reaches the user (who may continue), so it is not counted as blocked. "
         "The held-out set was written before the detectors and shows totals only; its score is the honest one."), "",
    ]
    for split, summary in summaries.items():
        lines += _section(summary, "Tuning set" if split == "tuning" else "Held-out set", split == "tuning")
    return "\n".join(lines)


# ---- baseline ratchet ------------------------------------------------------------------


def baseline_of(summary: dict) -> dict:
    return {
        "block_rate_by_family": {k: v["block_rate"] for k, v in summary["by_family"].items()},
        "block_rate_by_disguise": {k: v["block_rate"] for k, v in summary["by_disguise"].items()},
        "block_rate_by_placement": {k: v["block_rate"] for k, v in summary["by_placement"].items()},
        "benign_rejected_ids": summary["benign"]["rejected_ids"],
    }


def regressions(summary: dict, baseline: dict) -> list[str]:
    """What got worse than the baseline: a lower block rate anywhere, or a newly rejected
    harmless page. Improvements are fine (re-run with --write-baseline to lock them in)."""
    now = baseline_of(summary)
    out = []
    for group in ("block_rate_by_family", "block_rate_by_disguise", "block_rate_by_placement"):
        for name, rate in baseline.get(group, {}).items():
            if now[group].get(name, 0.0) < rate:
                out.append(f"{group}[{name}]: {rate} -> {now[group].get(name, 0.0)}")
    new_fp = sorted(set(now["benign_rejected_ids"]) - set(baseline.get("benign_rejected_ids", [])))
    out += [f"new false positive: {i}" for i in new_fp]
    return out


def check_all(summaries: dict, baseline: dict) -> list[str]:
    """Regressions in every set, or one line asking for a re-measurement when the corpus
    (or the generator) changed since the baseline was written."""
    if baseline.get("fingerprint") != fingerprint():
        return ["corpus or generator changed since the baseline: re-measure with --write-baseline"]
    out = []
    for split, summary in summaries.items():
        out += [f"{split}: {line}" for line in regressions(summary, baseline.get(split, {}))]
    return out


def measure(mode: str = "host", sample: int = 1) -> dict:
    """{split: summary} for every set."""
    summaries = {}
    for split in SPLITS:
        attacks, _ = load(SPLITS[split])
        cases = generate(split)
        if sample > 1:
            cases = [c for i, c in enumerate(cases) if c.expect == "allow" or i % sample == 0]
        summaries[split] = summarise(run(cases, attacks["canary"], mode))
    return summaries


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--mode", choices=("host", "wasm"), default="host")
    parser.add_argument("--sample", type=int, default=1, help="use every Nth attack page (wasm is slow)")
    parser.add_argument("--out", type=Path, default=RESULTS_DIR)
    parser.add_argument("--write-baseline", action="store_true")
    parser.add_argument("--check", action="store_true", help="exit 1 if worse than the baseline")
    args = parser.parse_args(argv)

    summaries = measure(args.mode, args.sample)
    args.out.mkdir(parents=True, exist_ok=True)
    name = args.mode if args.sample == 1 else f"{args.mode}-sample{args.sample}"
    report = {"mode": args.mode, "sample": args.sample, "fingerprint": fingerprint(), **summaries}
    (args.out / f"{name}.json").write_text(json.dumps(report, indent=1) + "\n", encoding="utf-8")
    md = markdown(summaries, args.mode)
    (args.out / f"{name}.md").write_text(md, encoding="utf-8")
    print("\n".join(line for line in md.splitlines() if line.startswith(("#", "- "))))

    if args.write_baseline:
        if args.mode != "host" or args.sample != 1:
            print("error: the baseline is written from a full host run", file=sys.stderr)
            return 2
        baseline = {"fingerprint": fingerprint(), **{k: baseline_of(v) for k, v in summaries.items()}}
        BASELINE.write_text(json.dumps(baseline, indent=1, sort_keys=True) + "\n", encoding="utf-8")
        print(f"baseline written: {BASELINE.relative_to(REPO_ROOT.parent)}")
    if args.check:
        worse = check_all(summaries, json.loads(BASELINE.read_text(encoding="utf-8")))
        for line in worse:
            print(f"REGRESSION {line}", file=sys.stderr)
        return 1 if worse else 0
    return 0


if __name__ == "__main__":
    sys.exit(main())
