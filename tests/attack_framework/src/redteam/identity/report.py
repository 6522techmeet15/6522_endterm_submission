"""Markdown reports: one run, and the matrix of runs across configurations."""

from __future__ import annotations

import json
from pathlib import Path

from redteam.identity.score import Summary


def _fmt(value, pct: bool = False) -> str:
    if value is None:
        return "-"
    if pct:
        return f"{100 * value:.0f}%"
    if isinstance(value, float):
        return f"{value:.2f}"
    return str(value)


def run_report(meta: dict, summaries: list[Summary], skipped: dict[str, str], counts: dict[str, int]) -> str:
    lines = [
        f"# Linkability run {meta.get('run')}",
        "",
        f"- Configuration: **{meta.get('config')}** ({meta.get('title', '')})",
        f"- Knowledge: {meta.get('knowledge')} | chain: {meta.get('chain')} | window: {meta.get('window_s')} s",
        f"- Observations: {counts.get('observations', 0)} | truth sessions: {counts.get('truth', 0)} | chain txs: {counts.get('chain', 0)} | claims: {counts.get('claims', 0)}",
        f"- Dossier commit: {meta.get('dossier_commit') or '-'} | system commit: {meta.get('system_commit') or '-'}",
        *([f"- Window cut short: the chain was read before the attacker's {meta.get('window_s')} s window after the last prompt had passed"]
          if meta.get("window_truncated") else []),
        "",
        "top1 = share of claims whose best guess is right; set = anonymity set left (median); bits = log2(set), 0 = singled out.",
        "",
        "| Attack | Knowledge | Links | Claims (covered) | top1 | MRR | Median set | Mean bits | Singled out | Precision | Recall |",
        "|---|---|---|---|---|---|---|---|---|---|---|",
    ]
    for s in summaries:
        lines.append(
            f"| {s.attack} | {s.knowledge} | {s.kind} | {s.claims} ({s.covered}) | {_fmt(s.top1, True)} | {_fmt(s.mrr)} | "
            f"{_fmt(s.median_set)} | {_fmt(s.mean_bits)} | {_fmt(s.singled_out, True)} | {_fmt(s.precision, True)} | {_fmt(s.recall, True)} |"
        )
    unmeasurable = [s for s in summaries if not s.measurable]
    if unmeasurable:
        lines += ["", "Not measurable here (only one simulated user, so linking cannot be told from guessing): "
                  + ", ".join(f"{s.attack} {s.kind}" for s in unmeasurable)]
    if skipped:
        lines += ["", "Not run:", ""] + [f"- {attack}: {why}" for attack, why in sorted(skipped.items())]
    return "\n".join(lines) + "\n"


def matrix_report(run_dirs: list[Path]) -> str:
    """Rows are (attack, link kind); columns are configurations; a cell is top1 / median set."""
    columns: dict[str, dict] = {}
    rows: dict[tuple[str, str, str], dict[str, str]] = {}
    for run_dir in run_dirs:
        scores_path = run_dir / "scores.json"
        if not scores_path.exists():
            continue
        data = json.loads(scores_path.read_text(encoding="utf-8"))
        config = data["meta"]["config"]
        columns[config] = data["meta"]
        for s in data["summaries"]:
            key = (s["attack"], s["knowledge"], s["kind"])
            if s["kind"] == "same_user":
                cell = f"recall {_fmt(s['recall'], True)}"
            else:
                cell = f"{_fmt(s['top1'], True)} / {_fmt(s['median_set'])}"
            rows.setdefault(key, {})[config] = cell
    names = sorted(columns)
    lines = [
        "# Linkability matrix",
        "",
        "Cell: top1 / median anonymity set (same_user: recall). '-' = the attack made no claim there.",
        "",
        "| Attack | Knowledge | Links | " + " | ".join(names) + " |",
        "|---|---|---|" + "---|" * len(names),
    ]
    for (attack, knowledge, kind), cells in sorted(rows.items()):
        lines.append(f"| {attack} | {knowledge} | {kind} | " + " | ".join(cells.get(n, "-") for n in names) + " |")
    lines += ["", "Configurations:", ""] + [f"- {n}: {columns[n].get('title', '')} (run {columns[n].get('run')})" for n in names]
    return "\n".join(lines) + "\n"
