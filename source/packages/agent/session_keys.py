"""Session keys for automatic payments, held on this computer — never in the browser (#386).

Before this, the session key lived in the page's IndexedDB, where a browser extension running in the
page's origin could read the encrypted record and decrypt it (the AES-GCM wrap key was
non-extractable, which blocks exporting the raw bytes but not calling ``decrypt``). So "encrypted at
rest" protected the key against disk theft but not against page-origin code.

Now the key is generated and kept here, in the chat server, as a ``0600`` file in the user data
folder. The page only ever learns its public address. When an automatic payment is due the page does
all the public work (building the ``redeemDelegations`` transaction or the EIP-712 delegation ticket,
reading gas/nonce from the RPC) and asks this module to sign; the private key never leaves this
process.

Honest limits:
- The key is unencrypted at rest (``0600``, like ``.env``), because automatic payments are
  unattended: no one is there to type a password when a scheduled payment fires. The real bound on a
  leaked key is the on-chain permission the user granted, enforced by the DelegationManager.
- The chat token still lets page-origin code *ask* this server to sign. This change stops key theft,
  not request-triggering. Narrowing what we agree to sign (the DelegationManager only, recipient and
  amount caps) is a follow-up; the on-chain limit remains the backstop until then.

The private key is never returned to any caller, never put in a response, and never logged.
"""

from __future__ import annotations

import json
import logging
import os
import re
import time
from pathlib import Path
from typing import Any

from eth_account import Account
from eth_account.messages import encode_typed_data

from agent_core import settings

log = logging.getLogger("ethps.session_keys")

#: 0x-prefixed 20-byte address.
_ADDRESS = re.compile(r"^0x[0-9a-fA-F]{40}$")
#: 0x-prefixed hex of any even length (calldata, bytes32 hashes, signatures).
_HEX = re.compile(r"^0x([0-9a-fA-F]{2})*$")
#: Canonical EIP712Domain field order (viem omits the EIP712Domain type and derives it from `domain`).
_DOMAIN_FIELDS: tuple[tuple[str, str], ...] = (
    ("name", "string"),
    ("version", "string"),
    ("chainId", "uint256"),
    ("verifyingContract", "address"),
    ("salt", "bytes32"),
)


class SessionKeyError(Exception):
    """A bad request (status 400) or a missing key (404). The message is fixed text, never key material."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


def keys_dir() -> Path:
    """Where the key files live: a ``session-keys`` folder in the user data folder, created 0700."""
    path = settings.DATA_DIR / "session-keys"
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    return path


# error-message-ok: the SessionKeyError messages below are 400s/404s for a malformed request from the
# page, which always sends well-formed requests; a user never sees them (the automation layer shows
# its own card message, like "grant the permission again"). The log lines carry only the slot.
def _check_account(account: Any) -> str:
    if not isinstance(account, str) or not _ADDRESS.match(account):
        raise SessionKeyError(400, "account must be a 0x-prefixed 20-byte address")  # error-message-ok: developer guard
    return account.lower()


def _check_chain(chain_id: Any) -> int:
    if isinstance(chain_id, bool) or not isinstance(chain_id, int) or not (1 <= chain_id <= 0xFFFFFFFF):
        raise SessionKeyError(400, "chainId must be a whole number in 1..4294967295")  # error-message-ok: developer guard
    return chain_id


def _slot(account: str, chain_id: int) -> str:
    return f"{chain_id}:{account}"


def _path(account: str, chain_id: int) -> Path:
    return keys_dir() / f"{chain_id}-{account}.json"


def _public(record: dict[str, Any]) -> dict[str, Any]:
    """The fields the page may see: no private key."""
    return {"address": record["address"], "account": record["account"], "chainId": record["chainId"], "createdAt": record["createdAt"]}


def _read(account: str, chain_id: int) -> dict[str, Any] | None:
    path = _path(account, chain_id)
    if not path.is_file():
        return None
    return json.loads(path.read_text())


def _write(record: dict[str, Any]) -> None:
    path = _path(record["account"], record["chainId"])
    # Write 0600 from the start: create with O_CREAT|O_EXCL where possible, else truncate an existing one.
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, json.dumps(record).encode())
    finally:
        os.close(fd)
    os.chmod(path, 0o600)


# ----------------------------------------------------------------------------- store

def create(account: Any, chain_id: Any) -> dict[str, Any]:
    """Make a new key for ``account`` on ``chain_id`` (replacing any existing one) and return its
    public info. The private key is written to disk and never returned."""
    acct_in = _check_account(account)
    chain = _check_chain(chain_id)
    acct = Account.create()
    record = {
        "address": acct.address,
        "account": acct_in,
        "chainId": chain,
        "createdAt": int(time.time() * 1000),
        "privateKey": "0x" + acct.key.hex(),
    }
    _write(record)
    log.info("created session key for %s", _slot(acct_in, chain))  # error-message-ok: server log, slot only
    return _public(record)


def info(account: Any, chain_id: Any) -> dict[str, Any] | None:
    """Public info for one stored key, or None if there is none."""
    record = _read(_check_account(account), _check_chain(chain_id))
    return _public(record) if record else None


def list_all() -> list[dict[str, Any]]:
    """Public info for every stored key (for the permissions dashboard)."""
    out: list[dict[str, Any]] = []
    for path in sorted(keys_dir().glob("*.json")):
        try:
            out.append(_public(json.loads(path.read_text())))
        except (json.JSONDecodeError, KeyError, OSError):
            continue  # a stray or damaged file is skipped, not fatal
    return out


def remove(account: Any, chain_id: Any) -> bool:
    """Delete the key for ``account`` on ``chain_id``. True if one was there."""
    path = _path(_check_account(account), _check_chain(chain_id))
    try:
        path.unlink()
        log.info("removed session key for %s", _slot(account.lower(), int(chain_id)))  # error-message-ok: server log, slot only
        return True
    except FileNotFoundError:
        return False


def _load_signer(account: str, chain_id: int):
    record = _read(account, chain_id)
    if not record:
        # error-message-ok: the page/automation shows its own "grant the permission again" card
        raise SessionKeyError(404, "no session key for this account and chain; grant the permission again on the permissions page")
    return Account.from_key(record["privateKey"])


# ----------------------------------------------------------------------------- signing

def _int(value: Any) -> int:
    """A uint/int field as it may arrive over JSON: an int, a decimal string, or a 0x-hex string."""
    if isinstance(value, bool):
        raise SessionKeyError(400, "a numeric field was a boolean")  # error-message-ok: developer guard
    if isinstance(value, int):
        return value
    if isinstance(value, str):
        try:
            return int(value, 16) if value.lower().startswith("0x") else int(value)
        except ValueError as error:
            raise SessionKeyError(400, "a numeric field was not a number") from error  # error-message-ok: developer guard
    raise SessionKeyError(400, "a numeric field was not a number")  # error-message-ok: developer guard


def sign_transaction(account: Any, chain_id: Any, transaction: Any) -> dict[str, str]:
    """Sign one EIP-1559 transaction the page built and return the raw signed transaction for the page
    to broadcast. The transaction's chainId must match the key's chain; the private key never leaves."""
    acct_in = _check_account(account)
    chain = _check_chain(chain_id)
    if not isinstance(transaction, dict):
        raise SessionKeyError(400, "transaction must be an object")  # error-message-ok: developer guard
    to = transaction.get("to")
    if not isinstance(to, str) or not _ADDRESS.match(to):
        raise SessionKeyError(400, "transaction.to must be a 0x-prefixed address")  # error-message-ok: developer guard
    data = transaction.get("data", "0x")
    if not isinstance(data, str) or not _HEX.match(data):
        raise SessionKeyError(400, "transaction.data must be 0x-prefixed hex")  # error-message-ok: developer guard
    tx_chain = _int(transaction["chainId"]) if "chainId" in transaction else chain
    if tx_chain != chain:
        raise SessionKeyError(400, "transaction.chainId does not match the key's chain")  # error-message-ok: developer guard
    for field in ("nonce", "gas", "maxFeePerGas", "maxPriorityFeePerGas"):
        if field not in transaction:
            raise SessionKeyError(400, f"transaction.{field} is required (the page fills it from the RPC)")  # error-message-ok: developer guard
    tx = {
        "to": to,
        "value": _int(transaction.get("value", 0)),
        "data": data,
        "nonce": _int(transaction["nonce"]),
        "gas": _int(transaction["gas"]),
        "maxFeePerGas": _int(transaction["maxFeePerGas"]),
        "maxPriorityFeePerGas": _int(transaction["maxPriorityFeePerGas"]),
        "chainId": chain,
        "type": 2,
    }
    signer = _load_signer(acct_in, chain)
    try:
        signed = signer.sign_transaction(tx)
    except (KeyError, TypeError, ValueError) as error:
        raise SessionKeyError(400, "the transaction could not be signed; check its fields") from error  # error-message-ok: developer guard
    log.info("signed transaction for %s", _slot(acct_in, chain))  # error-message-ok: server log, slot only
    return {"raw": "0x" + signed.raw_transaction.hex(), "hash": "0x" + signed.hash.hex()}


def _domain_types(domain: dict[str, Any]) -> list[dict[str, str]]:
    """The EIP712Domain type for the fields `domain` actually has, in canonical order (as viem does)."""
    return [{"name": name, "type": typ} for name, typ in _DOMAIN_FIELDS if name in domain]


def _coerce(value: Any, type_name: str, types: dict[str, list[dict[str, str]]]) -> Any:
    """Coerce a JSON value to what eth-account expects for its EIP-712 `type_name`: numbers to int,
    nested structs and arrays recursively; bytes, addresses and strings pass through."""
    if type_name.endswith("[]"):
        if not isinstance(value, list):
            raise SessionKeyError(400, "an array field was not an array")  # error-message-ok: developer guard
        element = type_name[:-2]
        return [_coerce(item, element, types) for item in value]
    if type_name in types:
        if not isinstance(value, dict):
            raise SessionKeyError(400, "a struct field was not an object")  # error-message-ok: developer guard
        return {field["name"]: _coerce(value.get(field["name"]), field["type"], types) for field in types[type_name]}
    if type_name.startswith(("uint", "int")):
        return _int(value)
    if type_name == "bool":
        if not isinstance(value, bool):
            raise SessionKeyError(400, "a bool field was not a boolean")  # error-message-ok: developer guard
        return value
    return value  # address, bytes, bytesN, string: eth-account takes the hex/str as given


def sign_typed_data(account: Any, chain_id: Any, typed_data: Any) -> dict[str, str]:
    """Sign one EIP-712 message the page built (a delegation ticket) and return the signature. The page
    sends {domain, types, primaryType, message} exactly as viem does (no EIP712Domain in `types`)."""
    acct_in = _check_account(account)
    chain = _check_chain(chain_id)
    if not isinstance(typed_data, dict):
        raise SessionKeyError(400, "typedData must be an object")  # error-message-ok: developer guard
    domain = typed_data.get("domain")
    types = typed_data.get("types")
    primary = typed_data.get("primaryType")
    message = typed_data.get("message")
    if not isinstance(domain, dict) or not isinstance(types, dict) or not isinstance(primary, str) or not isinstance(message, dict):
        raise SessionKeyError(400, "typedData needs domain, types, primaryType and message")  # error-message-ok: developer guard
    if primary not in types:
        raise SessionKeyError(400, "typedData.primaryType is not in typedData.types")  # error-message-ok: developer guard
    if "chainId" in domain and _int(domain["chainId"]) != chain:
        raise SessionKeyError(400, "typedData.domain.chainId does not match the key's chain")  # error-message-ok: developer guard
    full = {
        "types": {**types, "EIP712Domain": _domain_types(domain)},
        "domain": {name: (_int(domain[name]) if typ.startswith(("uint", "int")) else domain[name]) for name, typ in _DOMAIN_FIELDS if name in domain},
        "primaryType": primary,
        "message": _coerce(message, primary, types),
    }
    signer = _load_signer(acct_in, chain)
    try:
        signed = signer.sign_message(encode_typed_data(full_message=full))
    except (KeyError, TypeError, ValueError) as error:
        raise SessionKeyError(400, "the message could not be signed; check its types and fields") from error  # error-message-ok: developer guard
    log.info("signed typed data for %s", _slot(acct_in, chain))  # error-message-ok: server log, slot only
    return {"signature": "0x" + signed.signature.hex()}
