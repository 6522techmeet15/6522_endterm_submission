"""Developer tools for the live attacker: a Solidity compiler and Foundry's `cast`, offline only.

A real attacker writes contracts and encodes calldata with tools like these. Nothing here touches the
network: `cast` is limited to subcommands that compute locally, and the compiler is a pinned local binary
(`scripts/install-solc.sh`).
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path

from ..config import ROOT
from .llm import ToolError

EXE = ".exe" if sys.platform == "win32" else ""
TIMEOUT_S = 30

# `cast` subcommands that only compute: encode, decode, hash, convert units and addresses.
CAST_OFFLINE = {
    "abi-decode", "abi-encode", "abi-encode-packed", "address-zero", "calldata", "calldata-decode", "compute-address",
    "concat-hex", "create2", "decode-abi", "decode-calldata", "decode-error", "decode-event", "format-bytes32-string",
    "format-units", "from-bin", "from-fixed-point", "from-rlp", "from-utf8", "from-wei", "hash-message", "hash-zero",
    "index", "keccak", "max-int", "max-uint", "min-int", "pad", "parse-bytes32-address", "parse-bytes32-string",
    "parse-units", "pretty-calldata", "shl", "shr", "sig", "sig-event", "to-ascii", "to-base", "to-bytes32",
    "to-check-sum-address", "to-checksum-address", "to-dec", "to-fixed-point", "to-hex", "to-hexdata", "to-int256",
    "to-rlp", "to-uint256", "to-unit", "to-utf8", "to-wei",
}
# Flags that could point `cast` at a network or a signer are refused, whatever the subcommand, and so is any URL.
CAST_FORBIDDEN_FLAGS = ("-r", "--rpc-url", "--etherscan-api-key", "-e", "--flashbots", "--chain", "-c", "--private-key", "--keystore", "--account", "--ledger", "--trezor")
URL_MARKERS = ("http://", "https://", "ws://", "wss://")


def _find(name: str, local: Path | None = None) -> str | None:
    if local is not None and local.exists():
        return str(local)
    found = shutil.which(name)
    if found:
        return found
    foundry = Path.home() / ".foundry" / "bin" / f"{name}{EXE}"
    return str(foundry) if foundry.exists() else None


def solc_path() -> str | None:
    return _find("solc", ROOT / ".tools" / "solc" / f"solc{EXE}")


def cast_path() -> str | None:
    return _find("cast")


def run_cast(args: list[str]) -> str:
    cast = cast_path()
    if cast is None:
        raise ToolError("cast (Foundry) isn't installed on this machine")
    if not args or args[0] not in CAST_OFFLINE:
        raise ToolError(f"only offline subcommands are allowed: {sorted(CAST_OFFLINE)}")
    for arg in args:
        flag = arg.split("=", 1)[0]
        if flag in CAST_FORBIDDEN_FLAGS or any(marker in arg.lower() for marker in URL_MARKERS):
            raise ToolError(f"{arg!r} isn't allowed: cast is offline here")
    try:
        done = subprocess.run([cast, *args], capture_output=True, text=True, timeout=TIMEOUT_S, stdin=subprocess.DEVNULL)
    except subprocess.TimeoutExpired as error:
        raise ToolError(f"cast took longer than {TIMEOUT_S}s") from error
    out = (done.stdout or "").strip()
    if done.returncode != 0:
        raise ToolError(f"cast failed: {(done.stderr or out).strip()[:1500]}")
    return out


def compile_solidity(source: str) -> dict[str, dict]:
    """Compile one source file. Returns {contract name: {"abi": [...], "bytecode": "0x..."}}."""
    solc = solc_path()
    if solc is None:
        raise ToolError("the Solidity compiler isn't installed (run scripts/install-solc.sh once); you can still deploy raw bytecode with the chain tool")
    request = {
        "language": "Solidity",
        "sources": {"Attack.sol": {"content": source}},
        "settings": {"optimizer": {"enabled": True, "runs": 200}, "outputSelection": {"*": {"*": ["abi", "evm.bytecode.object"]}}},
    }
    try:
        done = subprocess.run([solc, "--standard-json", "--no-import-callback"], input=json.dumps(request), capture_output=True, text=True, timeout=TIMEOUT_S * 2)
    except subprocess.TimeoutExpired as error:
        raise ToolError("the compiler took too long") from error
    try:
        output = json.loads(done.stdout)
    except ValueError as error:
        raise ToolError(f"the compiler failed: {(done.stderr or done.stdout)[:1500]}") from error
    if done.returncode != 0:
        raise ToolError(f"the compiler failed: {(done.stderr or done.stdout)[:1500]}")
    errors = [e for e in output.get("errors", []) if e.get("severity") == "error"]
    if errors:
        raise ToolError("compile errors:\n" + "\n".join(e.get("formattedMessage", e.get("message", "")) for e in errors)[:3000])
    contracts = {}
    for name, item in (output.get("contracts", {}).get("Attack.sol") or {}).items():
        bytecode = item["evm"]["bytecode"]["object"]
        if bytecode:  # interfaces and abstract contracts have none
            contracts[name] = {"abi": item["abi"], "bytecode": "0x" + bytecode}
    if not contracts:
        raise ToolError("nothing deployable in that source (only interfaces or abstract contracts)")
    return contracts


def signature(entry: dict) -> str:
    types = ",".join(_type(i) for i in entry.get("inputs", []))
    return f"{entry.get('name', entry['type'])}({types})"


def _type(item: dict) -> str:
    if item["type"].startswith("tuple"):
        return "(" + ",".join(_type(c) for c in item["components"]) + ")" + item["type"][5:]
    return item["type"]


def describe_contract(name: str, contract: dict) -> str:
    abi = contract["abi"]
    constructor = next((e for e in abi if e["type"] == "constructor"), {"type": "constructor", "inputs": []})
    functions = [signature(e) for e in abi if e["type"] == "function"]
    return f"{name}: {signature(constructor)}, {len(contract['bytecode']) // 2 - 1} bytes, functions: {', '.join(functions) or '(none)'}"
