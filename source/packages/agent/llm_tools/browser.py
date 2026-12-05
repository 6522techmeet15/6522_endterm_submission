"""Tools the model may call but the browser runs (apps/web), against the user's wallet.

Their specs come from packages/contracts/tools/agent-tools.json, which the TypeScript registry
exports. Here only the spec is used; run() never executes.
"""

import json
from pathlib import Path
from typing import Any

from pydantic import BaseModel, ConfigDict

from agent_core.messages import ToolSpec
from agent_core.tools.base import Tool

CONTRACT = Path(__file__).resolve().parents[2] / "contracts" / "tools" / "agent-tools.json"


class _AnyArgs(BaseModel):
    model_config = ConfigDict(extra="allow")


class BrowserTool(Tool):
    """A tool the model may call but the browser executes. Only its spec is used here."""

    input_model = _AnyArgs

    def __init__(self, name: str, description: str, parameters: dict[str, Any], kind: str = "proposal"):
        self.name, self.description, self._parameters = name, description, parameters
        # read_only, check or proposal, from the contract. A tool without one is treated as a
        # proposal (the most restricted kind) by the tool-call guardrail.
        self.kind = kind

    def spec(self) -> ToolSpec:
        return ToolSpec(name=self.name, description=self.description, parameters=offered(self._parameters))

    @property
    def contract_parameters(self) -> dict[str, Any]:
        """The whole schema, earlier fields included: what the tool-call check accepts (llm_guardrails/tool_calls.py)."""
        return self._parameters

    async def run(self, args: BaseModel) -> str:
        raise RuntimeError(f"{self.name} runs in the browser, not on the server")


def offered(parameters: dict[str, Any]) -> dict[str, Any]:
    """The schema the model is shown: without the properties marked `deprecated` (#554). The page still reads them, from
    other callers and saved calls, so the tool-call check keeps them (BrowserTool.contract_parameters); the model gets
    one field per value, and no choice between four amount fields."""
    props = parameters.get("properties")
    if not isinstance(props, dict) or not any(isinstance(p, dict) and p.get("deprecated") for p in props.values()):
        return parameters
    kept = {k: v for k, v in props.items() if not (isinstance(v, dict) and v.get("deprecated"))}
    out = {**parameters, "properties": kept}
    if isinstance(parameters.get("required"), list):
        out["required"] = [r for r in parameters["required"] if r in kept]
    return out


def contract_tools(path: Path = CONTRACT) -> list[Tool]:
    contract = json.loads(path.read_text(encoding="utf-8"))
    return [
        BrowserTool(t["name"], t["description"], t["parameters"], t.get("kind", "proposal"))
        for t in contract["tools"]
    ]
