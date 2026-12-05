"""scripts/new_agent.py: the scaffolded sub-agent is importable, valid and registered."""

import importlib.util
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2] / "packages" / "agent"
_spec = importlib.util.spec_from_file_location("new_agent", ROOT / "scripts" / "new_agent.py")
new_agent = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(new_agent)


@pytest.fixture
def root(tmp_path: Path) -> Path:
    """A copy of sub_agents/ to scaffold into, so the real folder is never touched."""
    shutil.copytree(
        ROOT / "sub_agents",
        tmp_path / "sub_agents",
        ignore=shutil.ignore_patterns("__pycache__"),
    )
    return tmp_path


def load_agents(root: Path) -> list[dict]:
    """Import sub_agents.AGENTS from `root` in a fresh interpreter (agent_core from the repo)."""
    code = (
        "import json\n"
        "from sub_agents import AGENTS\n"
        "print(json.dumps([{'name': c.name, 'description': c.description,\n"
        "  'output': c.output_type.__name__,\n"
        "  'text': c.text_output, 'provider': c.model.provider, 'model': c.model.model,\n"
        "  'fields': sorted(c.output_type.model_fields)} for c in AGENTS]))\n"
    )
    env = {**os.environ, "PYTHONPATH": os.pathsep.join([str(root), str(ROOT)])}
    done = subprocess.run(  # check=False: the assert below shows stderr when it fails
        [sys.executable, "-c", code],
        cwd=root,
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
        encoding="utf-8",
    )
    assert done.returncode == 0, done.stderr
    return json.loads(done.stdout)


def scaffold(root: Path, *extra: str) -> int:
    return new_agent.main(["--no-input", "--root", str(root), *extra])


DESCRIPTION = 'Builds "transaction" proposals — never signs.'


def registered_names(root: Path) -> list[str]:
    """The agents already registered in the copied sub_agents/ (the app's real ones)."""
    names = [a["name"] for a in load_agents(root)]
    assert "wallet_assistant" in names
    return names


def test_structured_agent_is_created_registered_and_importable(root: Path) -> None:
    existing = registered_names(root)
    code = scaffold(
        root, "--name", "transaction_agent", "--description", DESCRIPTION,
        "--provider", "default", "--output", "structured",
    )  # fmt: skip
    assert code == 0
    folder = root / "sub_agents" / "transaction_agent"
    assert sorted(p.name for p in folder.iterdir()) == [
        "__init__.py", "agent.py", "output.py", "prompt.py", "tools.py",
    ]  # fmt: skip
    agents = load_agents(root)
    assert [a["name"] for a in agents] == [*existing, "transaction_agent"]
    created = agents[-1]
    assert created["output"] == "TransactionAgentOutput"
    assert created["description"] == DESCRIPTION
    assert created["text"] is False and created["fields"] == ["summary"]
    assert (created["provider"], created["model"]) == ("default", None)


def test_text_agent_with_its_own_model(root: Path) -> None:
    code = scaffold(
        root, "--name", "explainer", "--description", "Explains wallet concepts.",
        "--provider", "ollama", "--model", "qwen3:4b", "--output", "text",
    )  # fmt: skip
    assert code == 0
    (created,) = [a for a in load_agents(root) if a["name"] == "explainer"]
    assert created["text"] is True and created["fields"] == ["text"]
    assert (created["provider"], created["model"]) == ("ollama", "qwen3:4b")


def test_imports_stay_sorted_and_entries_keep_their_order(root: Path) -> None:
    existing = registered_names(root)
    for name in ("zeta_agent", "alpha_agent"):
        args = ["--name", name, "--description", "Test.", "--provider", "default"]
        assert scaffold(root, *args, "--output", "text") == 0
    init = (root / "sub_agents" / "__init__.py").read_text(encoding="utf-8")
    imports = [line for line in init.splitlines() if line.startswith("from sub_agents.")]
    assert imports == sorted(imports) and len(imports) == len(existing) + 2
    assert [a["name"] for a in load_agents(root)] == [*existing, "zeta_agent", "alpha_agent"]


@pytest.mark.parametrize(
    ("args", "message"),
    [
        (["--name", "Bad-Name", "--description", "x"], "snake_case"),
        (["--name", "class", "--description", "x"], "snake_case"),
        (["--name", "wallet_assistant", "--description", "x"], "already exists"),
        (["--name", "new_one", "--description", "x", "--provider", "ollama"], "needs a model"),
        (["--name", "new_one", "--description", "   "], "description is required"),
        (["--description", "x"], "snake_case"),  # --no-input: a missing name is an error
    ],
)
def test_bad_answers_write_nothing(root: Path, args: list[str], message: str, capsys) -> None:
    before = sorted(p.name for p in (root / "sub_agents").iterdir())
    init = (root / "sub_agents" / "__init__.py").read_text(encoding="utf-8")
    full = [*args]
    if "--provider" not in full:
        full += ["--provider", "default"]
    code = scaffold(root, *full, "--output", "structured")
    assert code == 1
    assert message in capsys.readouterr().err
    assert sorted(p.name for p in (root / "sub_agents").iterdir()) == before
    assert (root / "sub_agents" / "__init__.py").read_text(encoding="utf-8") == init


def write_init(root: Path, body: str) -> None:
    (root / "sub_agents" / "__init__.py").write_text(body, encoding="utf-8")


def test_blank_lines_and_comments_between_imports_are_fine(root: Path) -> None:
    existing = registered_names(root)
    args = ["--description", "Test.", "--provider", "default", "--output", "text"]
    assert scaffold(root, "--name", "alpha_agent", *args) == 0
    init = root / "sub_agents" / "__init__.py"
    text = init.read_text(encoding="utf-8").replace(
        "\nfrom sub_agents.wallet_assistant",
        "\n\n# the chat agent\nfrom sub_agents.wallet_assistant",
    )
    assert (
        "\n\n# the chat agent\nfrom sub_agents.wallet_assistant" in text
    )  # the gap is really there
    init.write_text(text, encoding="utf-8")
    assert scaffold(root, "--name", "beta_agent", *args) == 0
    names = [a["name"] for a in load_agents(root)]
    assert names == [*existing, "alpha_agent", "beta_agent"]


def test_the_first_sub_agent_can_be_added_to_an_empty_list(root: Path) -> None:
    shutil.rmtree(root / "sub_agents" / "wallet_assistant")
    write_init(root, "AGENTS = [\n    # new_agent.py: agents above this line\n]\n")
    args = ["--name", "first_agent", "--description", "Test.", "--provider", "default"]
    assert scaffold(root, *args, "--output", "text") == 0
    assert [a["name"] for a in load_agents(root)] == ["first_agent"]


def test_a_registration_problem_writes_nothing(root: Path, capsys) -> None:
    write_init(root, "AGENTS = []\n")  # no marker line
    args = ["--name", "orphan", "--description", "Test.", "--provider", "default"]
    assert scaffold(root, *args, "--output", "text") == 1
    assert "missing the line" in capsys.readouterr().err
    assert not (root / "sub_agents" / "orphan").exists()
    assert (root / "sub_agents" / "__init__.py").read_text(encoding="utf-8") == "AGENTS = []\n"


def test_the_name_agents_is_refused(root: Path, capsys) -> None:
    args = ["--name", "agents", "--description", "Test.", "--provider", "default"]
    assert scaffold(root, *args, "--output", "text") == 1
    assert "AGENTS is the list" in capsys.readouterr().err
