"""server_common/http_guard.py: the request checks the chat server and the document reader share."""

import json
from email.message import Message

import pytest

from server_common.http_guard import (
    RULES_FILE,
    check_request,
    host_allowed,
    is_json,
    media_type,
    origin_allowed,
    token_matches,
)

#: Shared with the TypeScript guard's tests (tests/apps/mcp/server.test.ts): both must give these answers.
CASES = json.loads((RULES_FILE.parent / "cases.json").read_text(encoding="utf-8"))

PORT = 8000
ORIGINS = frozenset({"http://localhost:5173"})
TOKEN = b"t" * 16


def headers(**values: str) -> Message:
    message = Message()
    for name, value in values.items():
        message[name.replace("_", "-")] = value
    return message


@pytest.mark.parametrize("host", CASES["hosts"]["allowed"])
def test_shared_cases_allowed_hosts(host: str) -> None:
    assert host_allowed(host, CASES["port"])


@pytest.mark.parametrize("host", [None, *CASES["hosts"]["refused"]])
def test_shared_cases_refused_hosts(host: str | None) -> None:
    assert not host_allowed(host, CASES["port"])


@pytest.mark.parametrize("content_type", CASES["jsonContentTypes"]["allowed"])
def test_shared_cases_json_content_types(content_type: str) -> None:
    assert is_json(content_type)


@pytest.mark.parametrize("content_type", [None, *CASES["jsonContentTypes"]["refused"]])
def test_shared_cases_other_content_types(content_type: str | None) -> None:
    assert not is_json(content_type)


def test_origin_must_be_listed_exactly_when_present() -> None:
    assert origin_allowed(None, ORIGINS)
    assert origin_allowed("http://localhost:5173", ORIGINS)
    for origin in ("null", "http://localhost:5174", "http://localhost:5173/", "https://evil.example"):
        assert not origin_allowed(origin, ORIGINS)


def test_token_must_match_and_be_configured() -> None:
    assert token_matches("t" * 16, TOKEN)
    assert not token_matches("t" * 15, TOKEN)
    assert not token_matches(None, TOKEN)
    assert not token_matches("anything", None)  # unset or too short: refuse everything
    assert not token_matches("", None)


def test_media_type_drops_parameters_and_case() -> None:
    assert media_type("Application/JSON; charset=utf-8") == "application/json"
    assert media_type(None) == ""


def check(h: Message, needs_token: bool = True):
    return check_request(h, port=PORT, origins=ORIGINS, token_header="X-Token", token=TOKEN, needs_token=needs_token)


def test_check_request_order_and_preflight() -> None:
    good = {"Host": "127.0.0.1:8000", "Origin": "http://localhost:5173", "X-Token": "t" * 16}
    assert check(headers(**good)) is None
    # Host first, then Origin, then the token.
    assert check(headers(**{**good, "Host": "evil.example:8000", "Origin": "https://evil.example"})) == "host"
    assert check(headers(**{**good, "Origin": "https://evil.example", "X-Token": "wrong"})) == "origin"
    assert check(headers(**{**good, "X-Token": "wrong"})) == "token"
    # A CORS preflight carries no token; Host and Origin are still checked.
    preflight = {"Host": "127.0.0.1:8000", "Origin": "http://localhost:5173"}
    assert check(headers(**preflight), needs_token=False) is None
    assert check(headers(**{**preflight, "Host": "evil.example:8000"}), needs_token=False) == "host"
