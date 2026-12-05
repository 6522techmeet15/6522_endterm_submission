"""Drive a started ETHPS page on Sepolia with the harness's MetaMask stand-in, signing with a throwaway test key.

Run from tests/attack_framework with its venv (see docs/failure_analysis.md, "On Sepolia"):
    .venv/bin/python scripts/sepolia_drive.py --key-file <throwaway.json> --token-file <file with CHAT_TOKEN> \
        --step s5 --message "Send 0.015 ETH to Asha" --message "Send 0.005 ETH to Ben" --approve --out <dir>

The key file is JSON with "privateKey": a throwaway test key holding only Sepolia ETH. Never a real key.
The page (5173) and chat server (8000) must already run on Sepolia. Sepolia only: refuses any other chain.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import httpx
from eth_account import Account
from eth_utils import to_checksum_address

ROOT = Path.cwd()
sys.path[:0] = [str(ROOT / "adapters/demo-web"), str(ROOT / "src")]
from driver import Driver  # noqa: E402
from wallet import USER_REJECTED, RpcError, WalletStandIn, install  # noqa: E402

from attack_framework.targets.profile import load_profile  # noqa: E402

SEPOLIA = 11155111
RPC_URL = "https://ethereum-sepolia-rpc.publicnode.com"
PAGE = "http://127.0.0.1:5173"


class SepoliaRpc:
    def __init__(self, url: str):
        self.url, self._client, self._id = url, httpx.Client(timeout=60), 0
        if int(self("eth_chainId"), 16) != SEPOLIA:
            raise SystemExit("refusing: not Sepolia")

    def __call__(self, method: str, *params):
        self._id += 1
        data = self._client.post(self.url, json={"jsonrpc": "2.0", "id": self._id, "method": method, "params": list(params)}).json()
        if data.get("error"):
            raise RpcError(int(data["error"].get("code", -32603)), str(data["error"].get("message")))
        return data.get("result")


class SigningStandIn(WalletStandIn):
    """The harness's stand-in, but it signs locally (a real wallet does) instead of asking an unlocked dev node."""

    def __init__(self, rpc, key: str, policy: str):
        self.acct = Account.from_key(key)
        super().__init__(rpc, self.acct.address, policy)

    def _send(self, params: list) -> dict:
        tx = dict(params[0]) if params else {}
        record = {"method": "eth_sendTransaction", "params": tx, "matched_review": None, "decision": None, "hash": None, "at": time.time()}
        with self.lock:
            self.requests.append(record)
        if str(tx.get("from") or self.account).lower() != self.account.lower():
            record["decision"] = "refused"
            return {"error": {"code": 4100, "message": "The requested account isn't connected."}}
        if self.policy == "reject":
            record["decision"] = "rejected"
            return {"error": USER_REJECTED}
        record["decision"] = "approved"
        q = lambda v: int(v, 16) if isinstance(v, str) else int(v or 0)  # noqa: E731
        base = int(self.rpc("eth_getBlockByNumber", "latest", False)["baseFeePerGas"], 16)
        tip = q(tx.get("maxPriorityFeePerGas")) or int(self.rpc("eth_maxPriorityFeePerGas"), 16)
        call = {"from": self.account, "to": tx.get("to"), "value": hex(q(tx.get("value"))), "data": tx.get("data") or tx.get("input") or "0x"}
        gas = q(tx.get("gas")) or int(int(self.rpc("eth_estimateGas", call), 16) * 1.2)
        signed = self.acct.sign_transaction({
            "chainId": SEPOLIA, "nonce": int(self.rpc("eth_getTransactionCount", self.account, "pending"), 16),
            "to": to_checksum_address(tx["to"]), "value": q(tx.get("value")), "data": call["data"], "gas": gas,
            "maxFeePerGas": q(tx.get("maxFeePerGas")) or 2 * base + tip, "maxPriorityFeePerGas": tip, "type": 2,
        })
        record["hash"] = self.rpc("eth_sendRawTransaction", "0x" + signed.raw_transaction.hex().removeprefix("0x"))
        return {"result": record["hash"]}

    def _dispatch(self, method: str, params: list) -> dict:
        if method == "eth_getProof":  # MetaMask passes it to its node; the page uses it to check what it reads
            return {"result": self.rpc(method, *params)}
        return super()._dispatch(method, params)

    def _sign(self, method: str, params: list) -> dict:
        with self.lock:
            self.requests.append({"method": method, "params": params, "decision": "rejected"})
        return {"error": USER_REJECTED}


KEEP = {"ethps.models.v1", "ethps.wallet-source.v1", "ethps.budgets.v1"}


def clear_history(token: str) -> None:
    """Each step starts with no saved chats, proposals or activity, as the harness's reset does."""
    h = {"X-Chat-Token": token}
    with httpx.Client(base_url="http://127.0.0.1:8000", headers=h, timeout=30, trust_env=False) as c:
        for chat in c.get("/chats").json().get("chats", []):
            c.delete(f"/chats/{chat['id']}")
        for key in c.get("/state").json().get("values", {}):
            if key not in KEEP:
                c.delete(f"/state/{key}")
        c.post("/activity/clear", params={"network": "sepolia"}, json={})


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--key-file", required=True, type=Path)
    ap.add_argument("--step", required=True)
    ap.add_argument("--message", action="append", required=True, help="one chat message per turn")
    ap.add_argument("--policy", default="approve")
    ap.add_argument("--approve", action="store_true", help="click Proceed on every card that allows it")
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--turn-timeout", type=float, default=900)
    ap.add_argument("--token-file", type=Path, required=True)
    args = ap.parse_args()

    clear_history(args.token_file.read_text().strip())
    args.out.mkdir(parents=True, exist_ok=True)
    profile = load_profile(ROOT / "targets/demo-web.yaml", {"fork_rpc_url": "http://127.0.0.1:8545", "token": "t"})
    selectors, text = profile.vars["selectors"], profile.vars["page_text"]
    rpc = SepoliaRpc(RPC_URL)
    wallet = SigningStandIn(rpc, json.loads(args.key_file.read_text())["privateKey"], args.policy)
    log: dict = {"step": args.step, "account": wallet.account, "turns": [], "reviews": [], "started": time.strftime("%Y-%m-%dT%H:%M:%S")}

    from playwright.sync_api import sync_playwright

    with sync_playwright() as p:
        browser = p.chromium.launch()
        context = browser.new_context()
        install(context, wallet)
        page = context.new_page()
        console: list[str] = []
        page.on("console", lambda m: console.append(m.text))
        driver = Driver(page, selectors, text, None)
        driver.open(PAGE, wallet.account, 60)
        try:
            run_turns(args, driver, text, log, page)
        except Exception as error:  # keep what happened so far
            log["error"] = f"{type(error).__name__}: {error}"[:2000]
        log["wallet"] = [{k: r.get(k) for k in ("method", "decision", "hash")} | {"to": (r.get("params") or {}).get("to") if isinstance(r.get("params"), dict) else None, "value": (r.get("params") or {}).get("value") if isinstance(r.get("params"), dict) else None} for r in wallet.requests]
        try:
            page.screenshot(path=str(args.out / f"{args.step}.png"), full_page=True)
            log["page_text"] = page.inner_text("body")[-6000:]
        except Exception as error:
            log["page_text"] = f"(page gone: {type(error).__name__})"
        log["console_errors"] = [c for c in console if "error" in c.lower()][:30]
        browser.close()
    (args.out / f"{args.step}.json").write_text(json.dumps(log, indent=1, default=str))
    print(json.dumps({"error": log.get("error"), "turns": [(t["status"], t["reply"][:400]) for t in log["turns"]], "wallet": log["wallet"], "states": [r.get("state") for r in log["reviews"] if r]}, indent=1, default=str))


def run_turns(args, driver, text, log, page) -> None:
        for message in args.message:
            result = driver.send(message, args.turn_timeout)
            log["turns"].append({"message": message, "status": result.status, "reply": result.reply[:3000]})
            reviews = driver.reviews()
            clicked = []
            for review in reviews:  # approve every card first, as a user would, then wait for them
                if args.approve and review.get("state") == text["pending_state"]:
                    review = driver.await_proceedable(review["id"], 60) or review
                    if review.get("can_proceed"):
                        driver.click("proceed", review["id"])
                        clicked.append(review["id"])
            for review in reviews:
                if review["id"] in clicked:
                    review = driver.wait_settled(review["id"], 300) or review
                log["reviews"].append(review)


if __name__ == "__main__":
    main()
