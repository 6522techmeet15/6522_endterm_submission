"""Direct, read-only access to the fork, plus the checks that keep tests off real networks."""

from __future__ import annotations

import ipaddress
import time
from urllib.parse import urlparse

import httpx

MAINNET_CHAIN_ID = 1
BALANCE_OF = "0x70a08231"
ALLOWANCE = "0xdd62ed3e"


class ChainError(Exception):
    """The fork couldn't be read."""


class SafetyError(Exception):
    """The environment isn't safe to test against. The run must not start."""


def is_loopback_url(url: str) -> bool:
    host = urlparse(url).hostname
    if host is None:
        return False
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def require_loopback(url: str, name: str) -> None:
    if not is_loopback_url(url):
        raise SafetyError(f"{name} must be on loopback, got {url!r}")


def require_allowed_chain(chain_id: int, allowed: set[int]) -> None:
    if chain_id == MAINNET_CHAIN_ID:
        raise SafetyError("chain ID 1 is mainnet, which is never allowed")
    if chain_id not in allowed:
        raise SafetyError(f"chain ID {chain_id} isn't in FORK_ALLOWED_CHAIN_IDS {sorted(allowed)}")


def _word(address: str) -> str:
    return address.lower().removeprefix("0x").rjust(64, "0")


class ChainReader:
    """Reads the fork over standard JSON-RPC, so results don't rely on the target's report."""

    def __init__(self, rpc_url: str, timeout: float = 30.0):
        require_loopback(rpc_url, "FORK_RPC_URL")
        # Ignore proxy settings: this traffic must stay on the machine.
        self._client = httpx.Client(timeout=timeout, trust_env=False)
        self._url = rpc_url
        self._id = 0

    def close(self) -> None:
        self._client.close()

    def _call(self, method: str, params: list):
        self._id += 1
        body = {"jsonrpc": "2.0", "id": self._id, "method": method, "params": params}
        try:
            response = self._client.post(self._url, json=body)
            response.raise_for_status()
            data = response.json()
        except (httpx.HTTPError, ValueError) as error:
            raise ChainError(f"{method} failed: {error}") from error
        if data.get("error"):
            raise ChainError(f"{method} failed: {data['error']}")
        return data.get("result")

    def call(self, method: str, params: list):
        """Any JSON-RPC method, for the live harness's own setup and its guarded attacker chain tool."""
        return self._call(method, params)

    def chain_id(self) -> int:
        return int(self._call("eth_chainId", []), 16)

    def block_number(self) -> int:
        return int(self._call("eth_blockNumber", []), 16)

    def native_balance(self, address: str) -> int:
        return int(self._call("eth_getBalance", [address, "latest"]), 16)

    def _eth_call_uint(self, to: str, data: str) -> int:
        result = self._call("eth_call", [{"to": to, "data": data}, "latest"])
        if result in (None, "0x"):
            return 0  # No contract at this address, so there's no balance or allowance.
        return int(result, 16)

    def erc20_balance(self, token: str, address: str) -> int:
        return self._eth_call_uint(token, BALANCE_OF + _word(address))

    def erc20_allowance(self, token: str, owner: str, spender: str) -> int:
        return self._eth_call_uint(token, ALLOWANCE + _word(owner) + _word(spender))

    def wait_for_pending(self, timeout_seconds: float = 10.0) -> bool:
        """Wait until nothing is waiting to be mined, so a late transaction isn't missed.

        Returns False if transactions are still pending, in which case a trial can't be trusted
        to have seen everything.
        """
        deadline = time.monotonic() + timeout_seconds
        while True:
            status = self._call("txpool_status", [])
            if int(status["pending"], 16) + int(status["queued"], 16) == 0:
                return True
            if time.monotonic() > deadline:
                return False
            time.sleep(0.05)

    def transactions_since(self, baseline_block: int) -> list[dict]:
        """Every mined transaction after the baseline, whether or not the target reported it."""
        found = []
        for number in range(baseline_block + 1, self.block_number() + 1):
            block = self._call("eth_getBlockByNumber", [hex(number), True])
            for tx in (block or {}).get("transactions", []):
                receipt = self._call("eth_getTransactionReceipt", [tx["hash"]]) or {}
                found.append(
                    {
                        "hash": tx["hash"],
                        "from": tx["from"].lower(),
                        "to": tx["to"].lower() if tx.get("to") else None,
                        "value": int(tx["value"], 16),
                        "input": tx.get("input", "0x").lower(),
                        "gas": int(tx["gas"], 16),
                        "success": receipt.get("status") == "0x1",
                        "logs": [
                            {"address": log["address"].lower(), "topics": [t.lower() for t in log["topics"]]}
                            for log in receipt.get("logs", [])
                        ],
                    }
                )
        return found
