"""No code here may import the system or refer to its folders by path, in either mode.

The dut's location appears only in a target profile's vars (targets/*.yaml), changed with
--target-var dut_path=... The team repo's location (helloWorld, the white-box dossier's source)
appears only in dossier/source.yaml, changed with AF_DOSSIER_REPO. Docs may describe both.
"""

import re
import subprocess

from attack_framework.config import ROOT

CODE = {".py", ".ts", ".js", ".mjs", ".cjs", ".tsx", ".sh"}
SKIP_DIRS = {".venv", "node_modules", ".pnpm-store", "dist", "runs", ".tools", ".superpowers", "docs", ".git"}
# "dut/", "../dut", '"dut"' or "'dut'" as a path part, but not words like "dut_path" or "the dut's".
DUT_PATH = re.compile(r"""(?:\.\./|/|["'])(?:dut|helloWorld)(?:/|["'])""")


def code_files():
    listed = subprocess.run(
        ["git", "ls-files", "--cached", "--others", "--exclude-standard"], cwd=ROOT, capture_output=True, text=True, check=True
    ).stdout.splitlines()
    for name in listed:
        path = ROOT / name
        if path.suffix in CODE and not SKIP_DIRS & set(path.relative_to(ROOT).parts) and path.exists():
            yield path


def test_no_code_refers_to_the_dut_folder():
    me = __file__
    offenders = [
        f"{path.relative_to(ROOT)}:{number}: {line.strip()}"
        for path in code_files()
        if str(path) != me
        for number, line in enumerate(path.read_text(errors="replace").splitlines(), 1)
        if DUT_PATH.search(line)
    ]
    assert offenders == [], "code refers to the dut by path; use a target profile var instead:\n" + "\n".join(offenders)


def test_the_pattern_catches_imports_and_paths_but_not_words():
    for bad in ['import x from "../../../dut/apps/a.js"', 'ROOT.parent / "dut"', "cwd='dut'", "path = '/x/dut/'", 'ROOT / "../helloWorld/x"', "'helloWorld'"]:
        assert DUT_PATH.search(bad), bad
    for fine in ["dut_path = profile.vars['dut_path']", "the dut's demo page", "# black-box dut"]:
        assert not DUT_PATH.search(fine), fine
