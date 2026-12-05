"""A clock time hidden as <TIME_n> is put back in a date argument in 24-hour form (span_reader/clock.py)."""

import json

import pytest

from agent_core.messages import Message, ToolCallPart
from llm_guardrails.tool_calls import validate
from span_reader.clock import clock, with_clock
from span_reader.redaction import redact_chat

DATE = {"type": "string", "maxLength": 16, "pattern": "^[0-9]{4}-[0-9]{2}-[0-9]{2}(T[0-9]{2}:[0-9]{2})?$"}


@pytest.mark.parametrize(
    ("written", "hhmm"),
    [("8pm", "20:00"), ("8 pm", "20:00"), ("8 p.m.", "20:00"), ("8:30pm", "20:30"), ("9am", "09:00"),
     ("9 a.m.", "09:00"), ("12am", "00:00"), ("12pm", "12:00"), ("20:00", "20:00"), ("08:30", "08:30")],
)
def test_a_clock_time_becomes_24_hour(written: str, hhmm: str) -> None:
    assert clock(written) == hhmm


@pytest.mark.parametrize("written", ["8", "noon", "evening", "midnight", "8 o'clock", "18 Dec 8pm", "", "25:00"])
def test_what_is_not_one_clock_time_is_not_guessed(written: str) -> None:
    assert clock(written) is None


def test_only_a_date_with_a_time_changes() -> None:
    assert with_clock("2026-12-18T8pm") == "2026-12-18T20:00"
    assert with_clock("2026-12-18T20:00") == "2026-12-18T20:00"
    assert with_clock("2026-12-18") == "2026-12-18"
    assert with_clock("2026-12-18T8") == "2026-12-18T8"  # no hour known: left for the tool-call check to refuse
    assert with_clock("Tuesday 8pm") == "Tuesday 8pm"
    assert with_clock("0.01") == "0.01"


def read(text: str, previous: str | None = None) -> list[dict]:
    """The tagger's reading: the amount and the clock time, wherever written."""
    out = []
    for value, kind in (("0.01", "amount"), ("8pm", "time"), ("8 o'clock", "time")):
        if (i := text.find(value)) >= 0:
            out.append({"start": i, "end": i + len(value), "text": value, "type": kind})
    return out


def scheduled(message: str) -> tuple[str, dict]:
    """What the model saw of `message`, and its scheduled payment put back."""
    r = redact_chat([Message.user(message)], ["Rahul"], read)
    seen = r.messages[-1].parts[0].text
    call = ToolCallPart(id="c1", name="propose_scheduled_payment", arguments=json.dumps(
        {"recipient": "<CONTACT_1>", "amount": "<AMT_1>", "date": "2026-12-18T<TIME_1>"}))
    return seen, json.loads(r.restore_call(call).arguments)


def test_a_hidden_12_hour_time_reaches_the_tool_in_24_hour_form() -> None:
    seen, args = scheduled("pay Rahul 0.01 ETH on 18th dec at 8pm")
    assert "8pm" not in seen and "<TIME_1>" in seen
    assert args == {"recipient": "Rahul", "amount": "0.01", "date": "2026-12-18T20:00"}
    assert validate(args["date"], DATE) is None


def test_a_hidden_time_without_a_clear_hour_is_still_refused() -> None:
    _, args = scheduled("pay Rahul 0.01 ETH on 18th dec at 8 o'clock")
    assert validate(args["date"], DATE) is not None


def test_other_arguments_are_put_back_as_before() -> None:
    r = redact_chat([Message.user("pay Rahul 0.01 ETH at 8pm")], ["Rahul"], read)
    call = ToolCallPart(id="c1", name="propose_transfer", arguments='{"recipient":"<CONTACT_1>","amountEth":"<AMT_1>","reason":"at <TIME_1>"}')
    assert r.restore_call(call).arguments == '{"recipient":"Rahul","amountEth":"0.01","reason":"at 8pm"}'
