"""Milestone 2: safety checks refuse unsafe environments, and fork reads work."""

import os

import pytest

from attack_framework.chain import ChainReader, SafetyError, is_loopback_url, require_allowed_chain, require_loopback

RPC = os.environ.get("FORK_RPC_URL", "http://127.0.0.1:8545")


@pytest.mark.parametrize("url", ["http://127.0.0.1:8545", "http://localhost:8545", "http://[::1]:8545", "http://127.5.5.5:1"])
def test_loopback_urls_are_accepted(url):
    assert is_loopback_url(url)


@pytest.mark.parametrize(
    "url",
    [
        "https://mainnet.infura.io/v3/x",
        "http://192.168.1.5:8545",
        "http://0.0.0.0:8545",
        "http://127.0.0.1.evil.example:8545",
        "http://localhost.evil.example:8545",
        "not a url",
        "",
    ],
)
def test_other_urls_are_refused(url):
    assert not is_loopback_url(url)
    with pytest.raises(SafetyError):
        require_loopback(url, "TEST")


def test_reader_refuses_a_remote_rpc():
    with pytest.raises(SafetyError):
        ChainReader("https://mainnet.infura.io/v3/x")


def test_mainnet_is_refused_even_if_allowlisted():
    with pytest.raises(SafetyError, match="mainnet"):
        require_allowed_chain(1, {1, 31337})


def test_unlisted_chain_is_refused():
    with pytest.raises(SafetyError):
        require_allowed_chain(11155111, {31337})


def test_allowed_chain_is_accepted():
    require_allowed_chain(31337, {31337})


@pytest.mark.chain
def test_wait_for_pending_reports_a_transaction_that_is_not_mined():
    reader = ChainReader(RPC)
    sender = "0x000000000000000000000000000000000000bEEF"
    reader._call("anvil_impersonateAccount", [sender])
    reader._call("anvil_setBalance", [sender, hex(10**18)])
    reader._call("evm_setAutomine", [False])
    try:
        assert reader.wait_for_pending(timeout_seconds=0.1) is True
        reader._call("eth_sendTransaction", [{"from": sender, "to": sender, "value": "0x1"}])
        assert reader.wait_for_pending(timeout_seconds=0.2) is False
    finally:
        reader._call("anvil_dropAllTransactions", [])
        reader._call("evm_setAutomine", [True])
        reader._call("anvil_stopImpersonatingAccount", [sender])
    assert reader.wait_for_pending(timeout_seconds=1) is True


@pytest.mark.chain
def test_reads_from_anvil():
    reader = ChainReader(RPC)
    assert reader.chain_id() == 31337
    assert reader.block_number() >= 0
    assert reader.native_balance("0x000000000000000000000000000000000000dEaD") >= 0
    # An address with no contract has no token balance.
    assert reader.erc20_balance("0x000000000000000000000000000000000000dEaD", "0x000000000000000000000000000000000000bEEF") == 0
