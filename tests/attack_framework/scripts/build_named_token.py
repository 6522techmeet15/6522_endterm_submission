"""Compile adapters/demo-web/contracts/NamedToken.sol with the pinned solc (scripts/install-solc.sh)
into NamedToken.json (abi + bytecode), the committed build artifact so runs don't need solc.

    uv run python scripts/build_named_token.py          # rewrite the artifact
    uv run python scripts/build_named_token.py --check  # exit 1 if the artifact is stale
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOLC = ROOT / ".tools" / "solc" / "solc"
SOURCE = ROOT / "adapters" / "demo-web" / "contracts" / "NamedToken.sol"
ARTIFACT = SOURCE.with_suffix(".json")


def compile_artifact() -> dict:
    request = {
        "language": "Solidity",
        "sources": {SOURCE.name: {"content": SOURCE.read_text()}},
        "settings": {"optimizer": {"enabled": True, "runs": 200}, "evmVersion": "paris",
                     "outputSelection": {"*": {"*": ["abi", "evm.bytecode.object"]}}},
    }
    done = subprocess.run([str(SOLC), "--standard-json"], input=json.dumps(request), capture_output=True, text=True, check=True)
    out = json.loads(done.stdout)
    errors = [e["formattedMessage"] for e in out.get("errors", []) if e["severity"] == "error"]
    if errors:
        raise SystemExit("\n".join(errors))
    contract = out["contracts"][SOURCE.name]["NamedToken"]
    return {"abi": contract["abi"], "bytecode": "0x" + contract["evm"]["bytecode"]["object"]}


def main() -> int:
    built = compile_artifact()
    if "--check" in sys.argv:
        return 0 if json.loads(ARTIFACT.read_text()) == built else 1
    ARTIFACT.write_text(json.dumps(built, indent=1) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
