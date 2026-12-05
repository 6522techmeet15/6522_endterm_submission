"""LLM_PROXY_URL: the route for hosted-model traffic (direct, or through a proxy the user chose)."""

import pytest

from agent_core.providers.egress import (
    DIRECT,
    PROXY_ENV,
    EgressConfigError,
    is_loopback,
    load_egress,
    parse_proxy_url,
)


@pytest.mark.parametrize("raw", [None, "", "   "])
def test_empty_means_direct(raw):
    egress = parse_proxy_url(raw)
    assert egress == DIRECT
    assert egress.route == "direct"
    assert egress.describe() == "direct"


@pytest.mark.parametrize(
    "raw",
    [
        "socks5h://127.0.0.1:9050",
        "SOCKS5H://127.0.0.1:9050",
        "http://proxy.example:3128",
        "https://proxy.example:443",
        "http://user:secret@proxy.example:3128",
        "http://proxy.example:3128/",
        "socks5h://[::1]:9050",
    ],
)
def test_accepts_http_https_and_socks5h(raw):
    egress = parse_proxy_url(raw)
    assert egress.route == "proxy"
    assert egress.proxy_url == raw.strip()


def test_refuses_socks5_without_h_because_dns_would_leak():
    with pytest.raises(EgressConfigError, match="socks5h://"):
        parse_proxy_url("socks5://127.0.0.1:9050")


@pytest.mark.parametrize(
    ("raw", "says"),
    [
        ("ftp://proxy.example:21", "must start with http://, https:// or socks5h://"),
        ("socks4://127.0.0.1:9050", "must start with"),
        ("127.0.0.1:9050", "must start with"),
        ("http://", "no proxy address"),
        ("socks5h://127.0.0.1", "needs the proxy's port"),
        ("http://proxy.example:99999", "not a valid address"),
        ("http://proxy.example:abc", "not a valid address"),
        ("http://proxy.example:3128/path", "no path"),
        ("http://proxy.example:3128?x=1", "no path"),
    ],
)
def test_refuses_unusable_values_and_says_how_to_fix(raw, says):
    with pytest.raises(EgressConfigError, match=says) as info:
        parse_proxy_url(raw)
    message = str(info.value)
    assert PROXY_ENV in message
    assert "restart the chat server" in message


def test_error_never_repeats_a_password():
    for raw in (
        "ftp://user:hunter2@proxy:21",
        "http://user:hunter2@proxy:99999",
        "socks5://user:hunter2@h:1",
    ):
        with pytest.raises(EgressConfigError) as info:
            parse_proxy_url(raw)
        assert "hunter2" not in str(info.value)


def test_describe_shows_where_but_never_a_password():
    described = parse_proxy_url("http://user:hunter2@proxy.example:3128").describe()
    assert described == "through proxy http://proxy.example:3128"
    assert "hunter2" not in described and "user" not in described
    assert (
        parse_proxy_url("socks5h://[::1]:9050").describe() == "through proxy socks5h://[::1]:9050"
    )


def test_this_machine_never_uses_the_proxy():
    egress = parse_proxy_url("socks5h://127.0.0.1:9050")
    for host in ("127.0.0.1", "localhost", "LOCALHOST", "::1", "[::1]"):
        assert is_loopback(host)
        assert egress.proxy_for(host) is None
    for host in ("openrouter.ai", "api.anthropic.com", "127.0.0.2", "10.0.0.1", None, ""):
        assert egress.proxy_for(host) == "socks5h://127.0.0.1:9050"
    assert DIRECT.proxy_for("openrouter.ai") is None


def test_load_reads_only_llm_proxy_url():
    assert load_egress({"HTTPS_PROXY": "http://other:1", "ALL_PROXY": "socks5h://x:1"}) == DIRECT
    assert load_egress({PROXY_ENV: "socks5h://127.0.0.1:9050"}).route == "proxy"


def test_an_unusable_value_means_direct_and_is_logged_without_its_password(caplog):
    assert load_egress({PROXY_ENV: "socks5://user:hunter2@127.0.0.1:9050"}) == DIRECT
    assert "socks5h://" in caplog.text and "directly" in caplog.text
    assert "hunter2" not in caplog.text
