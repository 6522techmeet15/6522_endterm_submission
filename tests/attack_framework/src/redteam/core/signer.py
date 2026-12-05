"""Signing for the simulated users' wallets, in the wallet_rpc door (what MetaMask does locally).

The MetaMask stand-in in the browser (wallet.py) forwards eth_sendTransaction to its node, which works on
Anvil (unlocked accounts) but not on a public testnet. This signer answers those calls with the test keys in
LINKABILITY_WALLET_KEYS, then sends the signed bytes to the real node, so the node sees exactly what
it would see from MetaMask: the nonce and gas reads, and eth_sendRawTransaction from the user's route.

Refuses to sign for chain id 1 or any chain without sends_allowed in chains.yaml: a transaction always carries this
chain's id, typed data must name this chain in its domain, and eth_sign (a raw hash, which can be anything,
a transaction for another chain too) is refused, as MetaMask does by default.
"""

from __future__ import annotations

import json
import os
import threading
import time
from collections.abc import Callable
from pathlib import Path

from eth_account import Account
from eth_account.messages import encode_defunct, encode_typed_data
from eth_utils import to_checksum_address

from redteam.core.chain import load_chains

RpcCall = Callable[[dict], dict]


class SignerError(Exception):
    pass


def _q(value) -> int:
    if value in (None, "", "0x"):
        return 0
    return int(value, 16) if isinstance(value, str) else int(value)


def _chain_id(value) -> int | None:
    """An EIP-712 domain's chainId, which apps write as a number, a decimal string or a 0x string; None if unreadable."""
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    text = str(value).strip().lower() if value is not None else ""
    try:
        return int(text, 16) if text.startswith("0x") else int(text, 10)
    except ValueError:
        return None


#: Anvil's own test mnemonic, printed by every `anvil` start: its accounts are public and hold free local ETH.
ANVIL_MNEMONIC = "test test test test test test test test test test test junk"
#: The Anvil account the harness uses when no key is set: #5, the main key, which funds each lane's own derived key.
#: The others belong to the system's local fixtures, whose deploy scripts need their deployer unused (nonce 0) to land
#: at fixed addresses: #9 the test token, #8 Uniswap, #7 the price feed, #3 CoW; #0-#2 hold the test token, and #4 is
#: a role in the cases family. Sending from any of those would break the system's fixtures.
ANVIL_ACCOUNTS = (5,)


def anvil_dev_keys() -> list[str]:
    """Anvil's public dev keys (ANVIL_ACCOUNTS), derived from its test mnemonic, never written down."""
    Account.enable_unaudited_hdwallet_features()
    return [Account.from_mnemonic(ANVIL_MNEMONIC, account_path=f"m/44'/60'/0'/0/{i}").key.to_0x_hex() for i in ANVIL_ACCOUNTS]


def main_keys(local: bool | None = None) -> list[str]:
    """The test keys in LINKABILITY_WALLET_KEYS (comma-separated), in order. On the local chain with none set, Anvil's
    public dev keys, so a suite there needs no setup; elsewhere [] when none are set. `local`: whether the chain is the
    local one (default: this process's chain)."""
    keys = [k.strip() for k in os.environ.get("LINKABILITY_WALLET_KEYS", "").split(",") if k.strip()]
    if keys:
        return keys
    if local is None:
        from redteam.core.chain import ChainError, current_chain

        try:
            local = current_chain().local
        except (ChainError, OSError):
            local = False
    return anvil_dev_keys() if local else []


class Signer:
    """`journal`: a JSONL file that gets one line per transaction the wallet was asked to send, with what
    it was (to, value, data) and what happened (the hash, or the node's refusal). It is the wallet's own
    record, not something an outside party sees, so it never goes in observations.jsonl."""

    def __init__(self, keys: list[str], chain_id: int, journal: Path | None = None):
        allowed = {c.chain_id for c in load_chains().values() if c.sends_allowed}
        if chain_id == 1 or chain_id not in allowed:
            raise SignerError(f"refusing to sign on chain {chain_id}: only {sorted(allowed)} allow sends")
        self.chain_id = chain_id
        self.accounts = {account.address.lower(): account for account in map(Account.from_key, keys)}
        self._id = 0
        self._lock = threading.Lock()  # one send at a time, so nonces don't collide
        # The next nonce this signer will use per address. Public nodes balance across backends, and one
        # that has not seen our last send yet answers a stale "pending" count; never go below our own.
        self._next_nonce: dict[str, int] = {}
        self.journal = journal
        self._journal_lock = threading.Lock()

    @classmethod
    def from_env(cls, chain_id: int) -> Signer:
        keys = main_keys()
        if not keys:
            raise SignerError("set LINKABILITY_WALLET_KEYS (comma-separated test keys, funded on the test chain)")
        return cls(keys, chain_id)

    def _call(self, rpc: RpcCall, method: str, *params) -> object:
        self._id += 1
        reply = rpc({"jsonrpc": "2.0", "id": self._id, "method": method, "params": list(params)})
        if reply.get("error"):
            raise SignerError(f"{method}: {reply['error']}")
        return reply.get("result")

    def handle(self, request: dict, rpc: RpcCall) -> dict:
        rid = request.get("id")
        try:
            return {"jsonrpc": "2.0", "id": rid, "result": self._dispatch(str(request.get("method")), list(request.get("params") or []), rpc)}
        except Exception as error:  # noqa: BLE001 - the page gets a JSON-RPC error, as from a wallet
            return {"jsonrpc": "2.0", "id": rid, "error": {"code": -32000, "message": f"{type(error).__name__}: {error}"}}

    def _account(self, address: str):
        account = self.accounts.get(str(address).lower())
        if account is None:
            raise SignerError(f"no test key for {address}")
        return account

    def _dispatch(self, method: str, params: list, rpc: RpcCall):
        if method in ("eth_accounts", "eth_requestAccounts"):
            return [a.address for a in self.accounts.values()]
        if method == "personal_sign":
            message, address = params[0], params[1]
            data = bytes.fromhex(message[2:]) if str(message).startswith("0x") else str(message).encode()
            return self._account(address).sign_message(encode_defunct(primitive=data)).signature.to_0x_hex()
        if method == "eth_sign":
            raise SignerError("eth_sign signs a raw hash, which could be anything (a transaction on another chain too): refused")
        if method.startswith("eth_signTypedData"):
            address, typed = params[0], params[1]
            typed = json.loads(typed) if isinstance(typed, str) else typed
            domain = typed.get("domain") if isinstance(typed, dict) else None
            named = _chain_id(domain.get("chainId")) if isinstance(domain, dict) else None
            if named != self.chain_id:
                # A domain for another chain (a mainnet Permit), or none at all (valid on every chain), is refused.
                raise SignerError(f"typed data for chain {named} refused: this wallet signs only for chain {self.chain_id}")
            return self._account(address).sign_message(encode_typed_data(full_message=typed)).signature.to_0x_hex()
        if method == "eth_sendTransaction":
            tx = dict(params[0])
            entry = {"t": time.time(), "from": str(tx.get("from", "")).lower(), "to": str(tx.get("to") or "").lower() or None,
                     "value": str(_q(tx.get("value"))), "data": str(tx.get("data") or tx.get("input") or "0x")}
            try:
                tx_hash = self._send(tx, rpc)
            except Exception as error:
                self._write_journal({**entry, "ok": False, "error": f"{type(error).__name__}: {error}"})
                raise
            self._write_journal({**entry, "ok": True, "tx_hash": tx_hash.lower()})
            return tx_hash
        raise SignerError(f"{method} is not a signing method")

    def _send(self, tx: dict, rpc: RpcCall) -> str:
        account = self._account(tx.get("from"))
        with self._lock:
            out = {
                "chainId": self.chain_id,
                "to": to_checksum_address(tx["to"]) if tx.get("to") else None,
                "value": _q(tx.get("value")),
                "data": tx.get("data") or tx.get("input") or "0x",
            }
            node_nonce = _q(self._call(rpc, "eth_getTransactionCount", account.address, "pending"))
            out["nonce"] = max(node_nonce, self._next_nonce.get(account.address.lower(), 0))
            # Fees the page suggested are used as given (MetaMask shows "site suggested" and keeps them);
            # missing ones are filled the way a wallet would.
            if tx.get("gasPrice") and not tx.get("maxFeePerGas"):
                out["gasPrice"] = _q(tx["gasPrice"])
            else:
                tip = _q(tx.get("maxPriorityFeePerGas")) or _q(self._call(rpc, "eth_maxPriorityFeePerGas"))
                fee = _q(tx.get("maxFeePerGas"))
                if not fee:
                    block = self._call(rpc, "eth_getBlockByNumber", "latest", False) or {}
                    fee = 2 * _q(block.get("baseFeePerGas")) + tip
                out.update(maxFeePerGas=fee, maxPriorityFeePerGas=tip, type=2)
            gas = _q(tx.get("gas") or tx.get("gasLimit"))
            if not gas:
                estimate = {k: v for k, v in tx.items() if k in ("from", "to", "value", "data", "input")}
                gas = _q(self._call(rpc, "eth_estimateGas", estimate))
            out["gas"] = gas
            signed = account.sign_transaction(out)
            tx_hash = str(self._call(rpc, "eth_sendRawTransaction", signed.raw_transaction.to_0x_hex()))
            self._next_nonce[account.address.lower()] = out["nonce"] + 1
            return tx_hash

    def _write_journal(self, entry: dict) -> None:
        if self.journal is None:
            return
        with self._journal_lock:
            self.journal.parent.mkdir(parents=True, exist_ok=True)
            with self.journal.open("a", encoding="utf-8") as out:
                out.write(json.dumps(entry) + "\n")


def read_journal(path: Path) -> list[dict]:
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]
