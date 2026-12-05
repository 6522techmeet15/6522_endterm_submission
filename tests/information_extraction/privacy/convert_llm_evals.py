"""Turns the local-llm-evals benchmark (github.com/Ethereum-dAI/local-llm-evals, MIT, pf/tests.benchmark.yaml,
508 cases) into privacy-eval cases: one row per distinct user turn, since every user turn would go to the
hosted model.

That benchmark scores tool calls, so it has no gold names or reasons. What it can measure for a masker:
- planted: ENS names (recipients, e.g. alice.eth), which must be hidden;
- keep: the words the wallet task needs (tokens, chains, protocols, actions), which must stay visible.
  The vocabulary below was fixed before any masker ran on this data;
- run_eval.py also counts any digit or hex left outside a placeholder (amounts, addresses).

  python tests/information_extraction/privacy/convert_llm_evals.py <path to pf/tests.benchmark.yaml>
"""

import json
import re
import sys
from pathlib import Path

import yaml

KEEP_VOCAB = [
    # tokens
    "ETH", "WETH", "USDC", "USDT", "DAI", "WBTC", "MATIC", "LINK", "UNI", "ARB",
    # chains and protocols
    "Ethereum", "mainnet", "Sepolia", "Arbitrum", "Optimism", "Polygon", "Uniswap", "Aave", "Safe", "Railgun",
    # actions and meaning words
    "send", "swap", "transfer", "exchange", "approve", "approval", "revoke", "buy", "sell", "bridge", "shield",
    "unshield", "receive", "spend", "cancel", "instead", "exactly", "half", "max", "gas", "balance", "chain",
    "transactions", "allowance", "allowances", "confirmation",
]
KEEP_RE = re.compile(r"(?<![\w.-])(" + "|".join(map(re.escape, KEEP_VOCAB)) + r")(?![\w-])", re.IGNORECASE)
ENS_RE = re.compile(r"(?<![\w.-])[A-Za-z0-9][A-Za-z0-9-]*\.eth(?![\w-])")


def user_turns(case: dict) -> list[str]:
    v = case["vars"]
    if "user_message" in v:
        return [v["user_message"]]
    return [m["content"] for m in v.get("messages", []) if m.get("role") == "user"]


def main(src: str) -> None:
    cases = yaml.safe_load(Path(src).read_text(encoding="utf-8"))
    seen: set[str] = set()
    rows = []
    for case in cases:
        meta = case["metadata"]
        for i, text in enumerate(user_turns(case)):
            if text in seen:
                continue
            seen.add(text)
            group = meta.get("category", "?").split("-")[0]
            if meta.get("language", "english") != "english":
                group = "non_english"
            rows.append({
                "id": f"{meta['id']}#{i}", "group": group, "text": text,
                "planted": [{"text": m, "type": "person"} for m in dict.fromkeys(ENS_RE.findall(text))],
                "keep": list(dict.fromkeys(m.group(0) for m in KEEP_RE.finditer(text))),
            })
    out = Path(__file__).with_name("held") / "llm_evals_cases.jsonl"
    out.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows), encoding="utf-8")
    print(f"wrote {len(rows)} rows ({sum(len(r['planted']) for r in rows)} ENS names, "
          f"{sum(len(r['keep']) for r in rows)} keep words) to {out}")


if __name__ == "__main__":
    main(sys.argv[1])
