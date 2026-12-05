"""Create a new sub-agent. Run from packages/agent:

    uv run python scripts/new_agent.py

It asks for a name, a description, a model and the output kind, writes sub_agents/<name>/ with
agent.py, prompt.py, tools.py and output.py, and registers the agent in sub_agents/__init__.py.
Every question can also be answered with a flag (for scripts and tests):

    uv run python scripts/new_agent.py --name transaction_agent \
        --description "Builds transaction proposals." --provider default --output structured

Then: write the prompt in prompt.py, the fields in output.py, and import tools in tools.py.
"""

import argparse
import json
import keyword
import re
import shutil
import sys
from collections.abc import Callable
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]  # packages/agent
sys.path.insert(0, str(ROOT))

from agent_core.providers.config import PROVIDER_NAMES, ModelChoice

OUTPUT_KINDS = ("structured", "text")
AGENTS_MARKER = "    # new_agent.py: agents above this line"
_NAME = re.compile(r"[a-z][a-z0-9_]*")
_MODEL_HINTS = {
    "ollama": 'an Ollama tag, e.g. "qwen3:4b"',
    "llama_cpp": "the path of a .gguf file",
    "openrouter": 'an OpenRouter model id, e.g. "openai/gpt-4o-mini"',
    "gemini": 'a Gemini model id, e.g. "gemini-flash-lite-latest"',
}


class ScaffoldError(Exception):
    pass


def check_name(name: str, root: Path = ROOT) -> str:
    if not _NAME.fullmatch(name) or keyword.iskeyword(name):
        raise ScaffoldError(f"name must be snake_case (e.g. transaction_agent), not {name!r}")
    if name.upper() == "AGENTS":
        raise ScaffoldError("an agent can't be named 'agents': AGENTS is the list itself")
    if (root / "sub_agents" / name).exists():
        raise ScaffoldError(f"sub_agents/{name} already exists")
    return name


def check_description(description: str) -> str:
    description = " ".join(description.split())
    if not description:
        raise ScaffoldError("a description is required: it says what the agent is for")
    return description


def check_model(provider: str, model: str | None) -> ModelChoice:
    try:
        return ModelChoice(provider, model or None)  # type: ignore[arg-type]
    except ValueError as e:
        raise ScaffoldError(str(e)) from e


def _q(value: str) -> str:
    """A double-quoted Python string literal (JSON string syntax is valid Python)."""
    return json.dumps(value, ensure_ascii=False)


def class_name(name: str) -> str:
    return "".join(part.capitalize() for part in name.split("_") if part) + "Output"


def render(name: str, description: str, choice: ModelChoice, output: str) -> dict[str, str]:
    """The files of a new sub-agent, by file name."""
    output_class = class_name(name)
    if choice.provider == "default":
        model = "ModelChoice()"
    else:
        model = f"ModelChoice(provider={_q(choice.provider)}, model={_q(choice.model)})"

    agent_py = f'''"""The {name} sub-agent. Everything that defines it is in CONFIG."""

from agent_core import AgentConfig, ModelChoice
from llm_guardrails.defaults import default_input_guardrails, default_output_guardrails
from sub_agents.{name}.output import {output_class}
from sub_agents.{name}.prompt import SYSTEM_PROMPT
from sub_agents.{name}.tools import TOOLS

CONFIG = AgentConfig(
    name={_q(name)},
    description={_q(description)},
    model={model},
    system_prompt=SYSTEM_PROMPT,
    tools=TOOLS,
    output_type={output_class},
    # The checks every agent runs on what goes in and comes out (see llm_guardrails/).
    input_guardrails=default_input_guardrails(),
    output_guardrails=default_output_guardrails(),
)
'''
    prompt_py = f'''"""System prompt for the {name} sub-agent."""

SYSTEM_PROMPT = """\\
You are {name}. TODO: say what this agent does, what it must never do, and when to use each tool.
"""
'''
    tools_py = f'''"""Tools the {name} sub-agent may call.

Tools live in llm_tools/ so every agent can share them. Import the ones this agent needs and
list them in TOOLS, for example:

    from llm_tools.some_module import SomeTool
    TOOLS = (SomeTool(),)
"""

from agent_core import Tool

TOOLS: tuple[Tool, ...] = ()
'''
    if output == "text":
        output_py = f'''"""What the {name} sub-agent returns."""

from agent_core import TextOutput


class {output_class}(TextOutput):
    """A free-text reply (the `text` field). Subclass BaseOutput instead for typed fields."""
'''
    else:
        output_py = f'''"""What the {name} sub-agent returns."""

from agent_core import BaseOutput


class {output_class}(BaseOutput):
    """The model must reply with exactly these fields. Replace the example field with yours."""

    summary: str  # TODO: this agent's fields
'''
    return {
        "__init__.py": "",
        "agent.py": agent_py,
        "prompt.py": prompt_py,
        "tools.py": tools_py,
        "output.py": output_py,
    }


_IMPORT_LINE = re.compile(r"from sub_agents\.\w+\.agent import CONFIG as \w+")


def registered(text: str, name: str) -> str:
    """sub_agents/__init__.py with the new agent added: its import, sorted among the other
    sub-agent imports, and its AGENTS entry above the marker. Changes nothing on disk."""
    lines = text.splitlines()
    if AGENTS_MARKER not in lines:
        raise ScaffoldError(f"sub_agents/__init__.py is missing the line {AGENTS_MARKER.strip()!r}")
    constant = name.upper()
    imports = [i for i, line in enumerate(lines) if _IMPORT_LINE.fullmatch(line)]
    block = sorted(
        [*(lines[i] for i in imports), f"from sub_agents.{name}.agent import CONFIG as {constant}"]
    )
    for i in reversed(imports):
        del lines[i]
    if imports:
        at = imports[0]
    else:  # the first sub-agent: put the imports above AGENTS, with a blank line between
        try:
            at = next(i for i, line in enumerate(lines) if line.startswith("AGENTS = ["))
        except StopIteration:
            raise ScaffoldError("sub_agents/__init__.py has no 'AGENTS = [' line") from None
        block.append("")
    lines[at:at] = block
    lines.insert(lines.index(AGENTS_MARKER), f"    {constant},")
    return "\n".join(lines) + "\n"


def create(
    name: str, description: str, provider: str, model: str | None, output: str, root: Path = ROOT
) -> Path:
    """Check everything (registration included) first, then write; undo the folder on failure."""
    name = check_name(name, root)
    description = check_description(description)
    choice = check_model(provider, model)
    if output not in OUTPUT_KINDS:
        raise ScaffoldError(f"output must be one of {OUTPUT_KINDS}, not {output!r}")
    init = root / "sub_agents" / "__init__.py"
    new_init = registered(init.read_text(encoding="utf-8"), name)
    files = render(name, description, choice, output)

    folder = root / "sub_agents" / name
    folder.mkdir()
    try:
        for file_name, content in files.items():
            (folder / file_name).write_text(content, encoding="utf-8")
        init.write_text(new_init, encoding="utf-8")
    except BaseException:
        shutil.rmtree(folder, ignore_errors=True)
        raise
    return folder


def _ask(question: str, check: Callable[[str], object], default: str | None = None) -> str:
    """Ask until `check` accepts the answer. An empty answer takes the default."""
    suffix = f" [{default}]" if default is not None else ""
    while True:
        answer = input(f"{question}{suffix}: ").strip()
        if not answer and default is not None:
            answer = default
        try:
            check(answer)
            return answer
        except ScaffoldError as e:
            print(f"  {e}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Create a new sub-agent in sub_agents/.")
    parser.add_argument("--name", help="snake_case folder and agent name")
    parser.add_argument("--description", help="what the agent is for, in one sentence")
    parser.add_argument("--provider", choices=PROVIDER_NAMES, help="default: the app-wide model")
    parser.add_argument("--model", help="model for a non-default provider")
    parser.add_argument("--output", choices=OUTPUT_KINDS, help="structured (typed fields) or text")
    parser.add_argument(
        "--no-input", action="store_true", help="never ask; a missing answer is an error"
    )
    parser.add_argument("--root", type=Path, default=ROOT, help=argparse.SUPPRESS)  # for tests
    args = parser.parse_args(argv)
    root: Path = args.root

    def answer(given, question, check, default=None):
        """The flag's value, else the default (with --no-input) or the user's answer."""
        if given:
            return given
        if args.no_input:
            if default is not None:
                return default
            check("")  # raises ScaffoldError naming what is missing
        return _ask(question, check, default)

    try:
        name = answer(args.name, "Agent name (snake_case)", lambda v: check_name(v, root))
        description = answer(args.description, "What is it for (one sentence)", check_description)
        provider = answer(
            args.provider,
            f"Provider ({', '.join(PROVIDER_NAMES)})",
            lambda v: v in PROVIDER_NAMES or _fail(f"choose one of {PROVIDER_NAMES}"),
            default="default",
        )
        model = args.model
        if provider != "default" and not model:
            hint = _MODEL_HINTS[provider]
            model = answer(None, f"Model ({hint})", lambda v: check_model(provider, v))
        output = answer(
            args.output,
            "Output (structured = typed fields, text = free text)",
            lambda v: v in OUTPUT_KINDS or _fail(f"choose one of {OUTPUT_KINDS}"),
            default="structured",
        )
        folder = create(name, description, provider, model, output, root)
    except ScaffoldError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    except (EOFError, KeyboardInterrupt):
        print("\ncancelled; nothing was written", file=sys.stderr)
        return 1

    shown = folder.relative_to(root) if folder.is_relative_to(root) else folder
    print(f"Created {shown} and registered it in sub_agents/__init__.py. Next:")
    print(f"  1. Write the system prompt in {shown / 'prompt.py'}")
    print(f"  2. Define the output fields in {shown / 'output.py'}")
    print(f"  3. Import the tools it needs from llm_tools/ in {shown / 'tools.py'}")
    return 0


def _fail(message: str) -> bool:
    raise ScaffoldError(message)


if __name__ == "__main__":
    sys.exit(main())
