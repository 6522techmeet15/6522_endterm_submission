from abc import ABC, abstractmethod

from pydantic import BaseModel

from agent_core.messages import ToolSpec


class Tool(ABC):
    name: str
    description: str
    input_model: type[BaseModel]

    @abstractmethod
    async def run(self, args: BaseModel) -> str:
        """`args` is an already-validated instance of `input_model`."""

    def spec(self) -> ToolSpec:
        return ToolSpec(
            name=self.name,
            description=self.description,
            parameters=self.input_model.model_json_schema(),
        )
