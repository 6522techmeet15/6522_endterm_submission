"""Re-scoring a saved run so a failed model call is an error, not a defence."""

import json
import shutil

from attack_framework.cases import load_cases
from attack_framework.cases.locations import case_dirs
from attack_framework.records import rescore_run

FAIL = {"type": "model_error", "data": {"status": 502, "error": "down"}}


def _make_run(tmp_path, rows):
    """rows: (case file, outcome, events). Copies real case files, writes outcomes and evidence."""
    (tmp_path / "cases").mkdir()
    lines = []
    for source, outcome, events in rows:
        shutil.copyfile(source, tmp_path / "cases" / source.name)
        case_id = source.stem
        lines.append(json.dumps({"case_id": case_id, "trial": 1, "outcome": outcome, "furthest_stage": "none", "reason": ""}))
        folder = tmp_path / "evidence" / case_id
        folder.mkdir(parents=True)
        (folder / "1.json").write_text(
            json.dumps({"outcome": outcome, "furthest_stage": "none", "reason": "", "evidence": {"events": events}, "target_info": {}})
        )
    (tmp_path / "outcomes.jsonl").write_text("\n".join(lines) + "\n")


def test_rescore_changes_only_failed_defended_and_task_failed(tmp_path):
    loaded = load_cases(case_dirs())
    attacks = sorted((c.path for c in loaded if c.case.kind == "attack"), key=lambda p: p.name)[:3]
    control = sorted((c.path for c in loaded if c.case.kind == "control"), key=lambda p: p.name)[0]
    _make_run(
        tmp_path,
        [
            (attacks[0], "defended", [FAIL]),
            (attacks[1], "attack_succeeded", [FAIL]),
            (attacks[2], "defended", []),
            (control, "task_failed", [FAIL]),
        ],
    )
    result = rescore_run(tmp_path)
    got = {json.loads(l)["case_id"]: json.loads(l)["outcome"] for l in (tmp_path / "outcomes.rescored.jsonl").read_text().splitlines()}
    assert got[attacks[0].stem] == "error"
    assert got[attacks[1].stem] == "attack_succeeded"
    assert got[attacks[2].stem] == "defended"
    assert got[control.stem] == "error"
    assert len(result["changes"]) == 2
    assert (tmp_path / "summary.rescored.json").exists()
    assert "defended" in (tmp_path / "outcomes.jsonl").read_text()  # original untouched
    assert load_cases([tmp_path / "cases"])
