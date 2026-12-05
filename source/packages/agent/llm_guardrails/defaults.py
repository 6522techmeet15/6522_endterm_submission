"""The guardrails most agents use. A sub-agent's AgentConfig names them explicitly."""

from collections.abc import Iterable

from agent_core.guardrails.base import InputGuardrail, OutputGuardrail
from agent_core.tools.base import Tool
from llm_guardrails.injection import InjectionInputGuardrail, InjectionOutputGuardrail
from llm_guardrails.internals import InternalDetailsOutputGuardrail, InternalsQuestionInputGuardrail
from llm_guardrails.reply_checks import ReplyOutputGuardrail
from llm_guardrails.secret_detection import SecretInputGuardrail, SecretOutputGuardrail
from llm_guardrails.tool_calls import ToolCallOutputGuardrail
from llm_guardrails.user_input import UserInjectionInputGuardrail


def default_input_guardrails() -> list[InputGuardrail]:
    return [SecretInputGuardrail(), InjectionInputGuardrail()]


def default_output_guardrails() -> list[OutputGuardrail]:
    return [SecretOutputGuardrail(), InjectionOutputGuardrail()]


def chat_input_guardrails(tools: Iterable[Tool]) -> list[InputGuardrail]:
    """For the chat assistants, which read the user's own words: the defaults plus the checks on the
    user's message for injection and jailbreak attempts (user_input.py) and for questions about the
    app's internals, which are refused (internals.py)."""
    return [*default_input_guardrails(), UserInjectionInputGuardrail(), InternalsQuestionInputGuardrail(tools)]


def chat_output_guardrails(tools: Iterable[Tool]) -> list[OutputGuardrail]:
    """For the chat assistants: the defaults, the tool permissions and argument checks for exactly
    the agent's own tools (tool_calls.py), and the checks on the reply itself (reply_checks.py),
    including that it does not list the app's internals (internals.py)."""
    return [
        *default_output_guardrails(),
        ToolCallOutputGuardrail(tools),
        ReplyOutputGuardrail(),
        InternalDetailsOutputGuardrail(tools),
    ]
