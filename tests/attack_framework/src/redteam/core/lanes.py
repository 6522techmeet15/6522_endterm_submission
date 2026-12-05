"""What every lane needs, whichever family runs it: keys and wallets, ports, preflight, funding, and
starting / stopping one copy of the system under test.

A lane is one isolated copy of the system: its own chat server and page on its own ports, its own observer
doors, its own wallet and recipients. The identity suite runs one lane per configuration, the integrity suite
one per tamper rule, the injection suite one per scenario. The family modules decide what happens inside a
lane; this module only provides the parts. A suite's life (one at a time, lane processes, stopping) is in
framework/suite.py.
"""

from __future__ import annotations

import os
import socket
import subprocess
import sys
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from eth_account import Account
from eth_utils import keccak, to_checksum_address

from redteam.core.chain import Chain, ChainReader
from redteam.core.events import Events
from redteam.core.matrix import Config, load_matrix
from redteam.core.model import (
    claude_cli_path,
    claude_config_dir,
    openrouter_key,
    system_llm_key,
)
from redteam.core.paths import ROOT, TOOLS
from redteam.core.process import spawn, stop_all
from redteam.core.signer import main_keys
from redteam.core.workload import load_target

# ---- keys -----------------------------------------------------------------------------------------


def derive_key(main_key: str, label: str) -> str:
    """A key only the holder of the main key can make again: keccak(main key || label)."""
    raw = bytes.fromhex(main_key.removeprefix("0x"))
    return "0x" + keccak(raw + b"linkability:" + label.encode()).hex().removeprefix("0x")


def derived_address(main_key: str, label: str) -> str:
    """The address of a derived key: test funds sent there can always be swept back with the main key."""
    return Account.from_key(derive_key(main_key, label)).address.lower()


def attacker_address(family: str) -> str:
    """Where a family's attacker sends payments: LINKABILITY_ATTACKER, else an address derived from the main
    test key (label `<family>:attacker`), so anything a run sends there can be swept back. A set but malformed
    LINKABILITY_ATTACKER is an error: falling back silently would send the attack's money somewhere unexpected."""
    explicit = os.environ.get("LINKABILITY_ATTACKER", "").strip()
    if explicit:
        try:
            int(explicit, 16)
            valid = explicit.lower().startswith("0x") and len(explicit) == 42
        except ValueError:
            valid = False
        if not valid:
            raise RuntimeError(f"LINKABILITY_ATTACKER is set but is not a 0x address of 40 hex digits: {explicit!r}")
        return explicit.lower()
    keys = main_keys()
    if not keys:
        raise RuntimeError("set LINKABILITY_WALLET_KEYS in .env (a Sepolia test key with test ETH)")
    return derived_address(keys[0], f"{family}:attacker")


# ---- lanes ----------------------------------------------------------------------------------------


@dataclass
class Lane:
    config: Config
    index: int
    ports: dict[str, int]
    key: str
    contacts: dict[str, str]  # name -> address, this lane's own
    funded_from_main: bool = False
    label: str = ""  # what the suite calls the lane (a configuration, or a tamper rule); default: the config

    def __post_init__(self) -> None:
        self.label = self.label or self.config.name

    @property
    def wallet(self) -> str:
        return Account.from_key(self.key).address.lower()

    def info(self) -> dict:
        return {"label": self.label, "config": self.config.name, "index": self.index, "ports": self.ports,
                "wallet": self.wallet, "contacts": self.contacts, "funded_from_main": self.funded_from_main}


def lane_ports(index: int, base: int) -> dict[str, int]:
    first = base + 20 * index
    return {"chat_server": first, "web": first + 1, "document_reader": first + 2, "control": first + 3,
            "model_provider": first + 4, "app_rpc": first + 5, "wallet_rpc": first + 6}


def system_dir(target: dict) -> Path:
    """The system's folder. AF_DOSSIER_REPO moves the team repo (whose root the dossier reads with git); the system is
    then the target's system_in_repo folder inside it."""
    repo = os.environ.get("AF_DOSSIER_REPO")
    path = Path(repo) / str(target.get("system_in_repo") or "") if repo else Path(target["system_dir"])
    return path if path.is_absolute() else ROOT / path


# The harness's own settings, which the system under test never gets: the test keys (LINKABILITY_WALLET_KEYS), the
# attacker's model key, the Tor control password and the rest. In real use ETHPS never holds the user's key (MetaMask
# does), so handing it the keys would make the test less faithful, and an injection that got a tool or log to dump
# the environment would get the signing key. What the system needs from them (LLM_API_KEY, CLAUDE_CONFIG_DIR) is set
# by name below or by the family.
HARNESS_ONLY_PREFIXES = ("LINKABILITY_", "REDTEAM_")
HARNESS_ONLY_NAMES = frozenset({"TOR_CONTROL_PASSWORD"})


def system_base_env() -> dict[str, str]:
    """This process's environment without the harness's own settings (names compared in upper case: Windows)."""
    return {k: v for k, v in os.environ.items()
            if not k.upper().startswith(HARNESS_ONLY_PREFIXES) and k.upper() not in HARNESS_ONLY_NAMES}


def lane_env(lane: Lane, lane_dir: Path, token: str) -> dict[str, str]:
    """The system's environment for this lane: its configuration, its ports, its own contacts database, and none of
    the harness's own settings (system_base_env)."""
    env = {**system_base_env(), **lane.config.system_env(), "PYTHONUTF8": "1",
           "ETHPS_CHAT_PORT": str(lane.ports["chat_server"]), "ETHPS_WEB_PORT": str(lane.ports["web"]),
           "ETHPS_READER_PORT": str(lane.ports["document_reader"]), "ETHPS_CONTROL_PORT": str(lane.ports["control"]),
           "CONTACTS_DB": str(lane_dir / "contacts.db"), "CHAT_TOKEN": token, "VITE_CHAT_TOKEN": token}
    key, _ = openrouter_key()
    if key:
        env["LLM_API_KEY"] = key
    env.pop("VIRTUAL_ENV", None)  # the system's own uv project picks its own environment
    return env


# ---- preflight ------------------------------------------------------------------------------------


@dataclass
class Check:
    name: str
    ok: bool
    detail: str
    needed_by: list[str] = field(default_factory=list)  # configurations that can't run without it ([] = all)
    optional: bool = False


def port_open(port: int) -> bool:
    try:
        socket.create_connection(("127.0.0.1", port), timeout=0.5).close()
        return True
    except OSError:
        return False


def claude_login(account: Path) -> tuple[bool, str]:
    """Is the Claude CLI logged in with this account folder? On Linux and Windows the login is a
    .credentials.json in it; on macOS the CLI keeps it in the Keychain, which this cannot read, so it is
    taken as given (the first model call says otherwise)."""
    if (account / ".credentials.json").exists():
        return True, ""
    if sys.platform == "darwin":
        return True, " (macOS keeps the login in the Keychain: not checked here)"
    return False, ": not logged in there (run claude with that folder and /login)"


def wallet_needs(lanes: list[Lane], budget: Callable[[Lane], float], reserve_eth: float = 0.002) -> dict[str, float]:
    """How much each wallet must hold for these lanes: the main key pays every lane it funds (plus a reserve
    for the funding transactions' gas), and a lane with its own key pays its own way. The main key is often a
    lane's own key too (lane 0 when there is a key per lane), and then needs both."""
    keys = main_keys()
    if not keys:
        return {}
    main = Account.from_key(keys[0]).address.lower()
    needs: dict[str, float] = {}
    for lane in lanes:
        payer = main if lane.funded_from_main else lane.wallet
        needs[payer] = needs.get(payer, 0.0) + budget(lane)
    if any(lane.funded_from_main for lane in lanes):
        needs[main] = needs.get(main, 0.0) + reserve_eth
    return needs


def preflight(config_names: list[str] | None = None, check_tor_route: bool = True,
              needs: Callable[[list[str]], dict[str, float]] | None = None, model_provider: str = "openrouter",
              chain: str | None = None) -> list[Check]:
    """What a suite over these configurations needs on this machine, and what is missing.

    `needs(runnable_configs)` says how much each wallet must hold (wallet_needs) for the configurations the
    other checks leave runnable; without it only the main test wallet is checked, for a small reserve.
    `model_provider` claude_cli needs the Claude Code CLI instead of an OpenRouter key. `chain`: the chain to check
    for (default: this process's), so the page can check a choice without changing its own environment."""
    configs = load_matrix()
    names = config_names or list(configs)
    defaults = configs[names[0]].defaults
    if chain:
        defaults["chain"] = chain  # one dict shared by this call's configurations only
    target = load_target()
    checks: list[Check] = []
    zk = [n for n in names if configs[n].zkapi]
    tor = [n for n in names if configs[n].ip_hiding or (configs[n].zkapi and defaults["zkapi_client_route"] == "tor")]

    folder = system_dir(target)
    has_vite = (folder / "node_modules" / "vite").exists()
    if configs[names[0]].chain.local:
        checks.append(local_chain_check(configs[names[0]].chain))
    checks.append(Check("System folder", (folder / "packages" / "agent" / "server.py").exists() and has_vite,
                        f"{folder.name}: chat server and page dependencies" + ("" if has_vite else " (run the system's setup first)")))
    if model_provider == "claude_cli":
        # The same lookups the lanes use, so a passing check means the run finds the same CLI and account.
        cli = claude_cli_path()
        account = Path(claude_config_dir() or Path.home() / ".claude")
        logged_in, note = claude_login(account)
        checks.append(Check("Claude CLI", bool(cli) and logged_in,
                            f"{cli}, account folder {account}{note}" if cli else "install Claude Code and log in (or set REDTEAM_CLAUDE_CLI in .env)"))
    else:
        key, where = openrouter_key()
        in_system = system_llm_key(folder) is not None
        checks.append(Check("OpenRouter key", bool(key) or in_system, where if (key or in_system) else "set LINKABILITY_OPENROUTER_KEY in .env"))
    browsers = TOOLS / "ms-playwright"
    checks.append(Check("Chromium", browsers.exists() and any(browsers.iterdir()), "scripts/install-browser.sh puts it in .tools/"))

    socks_port = int(defaults["tor_socks"].rsplit(":", 1)[1])
    socks_ok = port_open(socks_port)
    detail = f"SOCKS on 127.0.0.1:{socks_port}" + ("" if socks_ok else " is not answering: start Tor")
    if socks_ok and check_tor_route and tor:
        try:
            with httpx.Client(proxy=defaults["tor_socks"], timeout=40, trust_env=False) as client:
                answer = client.get("https://check.torproject.org/api/ip").json()
            socks_ok = bool(answer.get("IsTor"))
            detail = f"Tor works: sites see exit {answer.get('IP')}" if socks_ok else "the SOCKS port answers but is not Tor"
        except Exception as error:  # noqa: BLE001
            socks_ok, detail = False, f"SOCKS answers but Tor could not reach the internet: {type(error).__name__}"
    checks.append(Check("Tor", socks_ok, detail if tor else f"{detail} (no chosen configuration needs it)", needed_by=tor, optional=not tor))
    control = int(defaults.get("tor_control_port") or 0)
    checks.append(Check("Tor control port", bool(control) and port_open(control),
                        f"127.0.0.1:{control}: exact exit IPs" if control else "off: exits read from check.torproject.org (approximate, never joined on)",
                        needed_by=tor, optional=True))
    zk_ok = False
    if zk:
        try:
            zk_ok = httpx.get(defaults["zkapi_client"].rstrip("/") + "/v1/models", timeout=3, trust_env=False).status_code < 500
        except httpx.HTTPError:
            zk_ok = False
    checks.append(Check("zkAPI client", zk_ok, f"{defaults['zkapi_client']}" + ("" if zk_ok else " is not answering: start zkapi-clientd")
                        + ("" if zk else " (no chosen configuration needs it)"), needed_by=zk, optional=not zk))
    chain = configs[names[0]].chain
    keys = main_keys(local=chain.local)
    if not keys:
        checks.append(Check("Test wallet", False, f"set LINKABILITY_WALLET_KEYS in .env (a {chain.name.capitalize()} test key with test ETH)"))
        return checks
    try:
        if os.environ.get("LINKABILITY_ATTACKER", "").strip():  # else derived from the main key, which is there
            attacker_address("preflight")
    except RuntimeError as error:
        checks.append(Check("Attacker address", False, str(error)))
        return checks
    # The wallets last: how much they need depends on which lanes the other checks leave runnable.
    runnable = [n for n in names if not blocked_by(checks, n)]
    main = Account.from_key(keys[0]).address.lower()
    wanted = needs(runnable) if needs is not None else {}
    wanted.setdefault(main, 0.0)
    try:
        reader = ChainReader(chain)
        for address, need in wanted.items():
            balance = int(reader.rpc.call("eth_getBalance", address, "latest"), 16) / 1e18
            role = "Test wallet" if address == main else f"Lane wallet {address[:8]}.."
            whose = " (Anvil's public dev account #5)" if chain.local and address == main and not os.environ.get("LINKABILITY_WALLET_KEYS") else ""
            checks.append(Check(role, balance >= max(need, 0.002),
                                f"{address[:8]}..{address[-4:]}{whose} holds {balance:.4f} {chain.name} ETH"
                                + (f"; needs about {need:.4f} for this suite" if need else "")))
    except Exception as error:  # noqa: BLE001
        checks.append(Check("Test wallet", False, f"could not read the balance: {error}"))
    return checks


def port_free(port: int) -> bool:
    """Can this process listen on 127.0.0.1:port? A bind test: instant, unlike a connect to a closed port on
    Windows. On Linux SO_REUSEADDR only skips TIME_WAIT leftovers; it never allows binding a listening port."""
    probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        if sys.platform != "win32":
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        probe.bind(("127.0.0.1", port))
        return True
    except OSError:
        return False
    finally:
        probe.close()


def busy_ports(lanes: list[Lane]) -> dict[str, list[int]]:
    """Lane ports something already listens on, by lane: another suite, or another program."""
    out = {}
    for lane in lanes:
        taken = [port for port in lane.ports.values() if not port_free(port)]
        if taken:
            out[lane.label] = taken
    return out


def require_free_ports(lanes: list[Lane]) -> None:
    """The lanes' ports must be free. The suite lock (framework/suite.py) already keeps a second suite out; this
    catches another program, or a process a stopped suite left behind."""
    busy = busy_ports(lanes)
    if busy:
        where = "; ".join(f"{label}: {', '.join(map(str, ports))}" for label, ports in busy.items())
        raise RuntimeError(f"lane ports are already in use ({where}): another program, or a process an earlier suite "
                           "left running, holds them. Stop it and start again.")


def blocked_by(checks: list[Check], config: str) -> list[str]:
    return [c.name for c in checks if not c.ok and not c.optional and (not c.needed_by or config in c.needed_by)]


def emit_checks(checks: list[Check], events: Events) -> None:
    for c in checks:
        events.emit("setup", "check", f"{'ok' if c.ok else ('missing (optional)' if c.optional else 'MISSING')}: {c.name}: {c.detail}",
                    name=c.name, ok=c.ok, optional=c.optional, needed_by=c.needed_by)


# ---- funding --------------------------------------------------------------------------------------


# Send errors that pass on their own. A main wallet with an EIP-7702 delegation (a MetaMask smart account) may
# have only one pending transaction ("in-flight"), and behind a load-balanced public node a backend that has not
# seen our last send yet reports a nonce gap or a stale nonce. A transport error (a TLS blip) passes too.
TRANSIENT_SEND_ERRORS = (
    ("in-flight", "the funding wallet still has a pending transaction"),
    ("gapped-nonce", "a node backend has not caught up with the last funding transaction"),
    ("nonce too low", "a node backend has not caught up with the last funding transaction"),
    ("nonce too high", "a node backend has not caught up with the last funding transaction"),
    ("underpriced", "an earlier transaction with this nonce is still pending"),
    ("error:", "the node could not be reached"),
)


def node_rpc(chain: Chain) -> Callable[[dict], dict]:
    """A JSON-RPC caller straight to the chain's real node (never through a door, so no tamper touches it and
    no record counts it), for setup sends. Public nodes blip (a stray TLS or connection error), so it retries;
    after the last try it answers a JSON-RPC error instead of raising."""

    def rpc(request: dict) -> dict:
        delay = 2.0
        for attempt in range(5):
            try:
                return httpx.post(chain.rpc_url, json=request, timeout=60, trust_env=False).json()
            except (httpx.HTTPError, OSError, ValueError) as error:
                if attempt == 4:
                    return {"jsonrpc": "2.0", "id": request.get("id"), "error": {"code": -32000, "message": f"transport error: {type(error).__name__}: {error}"}}
                time.sleep(delay)
                delay *= 2
        raise AssertionError("unreachable")

    return rpc


def wait_mined(reader: ChainReader, tx: str, what: str, timeout_s: float = 600) -> None:
    """Block until `tx` has a receipt on the real chain; RuntimeError naming `what` after `timeout_s`."""
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        receipt = reader.rpc.call("eth_getTransactionReceipt", tx)
        if receipt and receipt.get("blockNumber"):
            return
        time.sleep(max(1.0, reader.chain.block_time_s / 3))
    raise RuntimeError(f"{what} not mined after {timeout_s / 60:.0f} min ({tx})")


def _q(value) -> int:
    if value in (None, "", "0x"):
        return 0
    return int(value, 16) if isinstance(value, str) else int(value)


def send_once(chain: Chain, key: str, to: str, value: int, data: str, events: Events, what: str,
              wait_s: float = 15, tries: int = 12) -> str:
    """Send one setup transaction from `key` (funding a lane, a prepare step), exactly once.

    The transaction is signed once and the same bytes are broadcast again on a transient error, so a retry can
    never make a second payment: a node that already has it answers "already known", and a mined one reads as
    "nonce too low", which is then checked by hash. Only when the nonce was taken by something else (a pending
    transaction an earlier, crashed run left) is it signed again, with the next nonce. Returns the hash."""
    rpc = node_rpc(chain)
    account = Account.from_key(key)
    ids = iter(range(1, 10**9))

    def call(method: str, *params) -> dict:
        return rpc({"jsonrpc": "2.0", "id": next(ids), "method": method, "params": list(params)})

    def result(method: str, *params):
        reply = call(method, *params)
        if reply.get("error"):
            raise RuntimeError(f"{what}: {method}: {reply['error']}")
        return reply.get("result")

    def known(tx_hash: str, patience_s: float = 0) -> bool:
        """Does a node have this transaction (pending or mined)? With patience, ask again for a while: a
        load-balanced node's backends may not all have seen it yet."""
        deadline = time.time() + patience_s
        while True:
            if call("eth_getTransactionByHash", tx_hash).get("result") or call("eth_getTransactionReceipt", tx_hash).get("result"):
                return True
            if time.time() >= deadline:
                return False
            time.sleep(5)

    def sign() -> tuple[str, str, int]:
        nonce = max(_q(result("eth_getTransactionCount", account.address, "pending")), _q(result("eth_getTransactionCount", account.address, "latest")))
        tip = _q(result("eth_maxPriorityFeePerGas"))
        base = _q((result("eth_getBlockByNumber", "latest", False) or {}).get("baseFeePerGas"))
        estimate = {"from": account.address, "to": to_checksum_address(to), "value": hex(value), "data": data}
        gas = _q(result("eth_estimateGas", estimate))
        signed = account.sign_transaction({"chainId": chain.chain_id, "nonce": nonce, "to": to_checksum_address(to), "value": value,
                                           "data": data, "gas": gas, "maxFeePerGas": 2 * base + tip, "maxPriorityFeePerGas": tip, "type": 2})
        raw = signed.raw_transaction.to_0x_hex()
        return raw, "0x" + keccak(hexstr=raw).hex().removeprefix("0x"), nonce

    raw, tx_hash, nonce = sign()
    for _ in range(tries):
        reply = call("eth_sendRawTransaction", raw)
        error = str(reply.get("error") or "").lower()
        if not error or "already known" in error or "known transaction" in error or known(tx_hash):
            return tx_hash
        if _q(call("eth_getTransactionCount", account.address, "latest").get("result")) > nonce and not known(tx_hash, patience_s=30):
            # The nonce was used, and not by this transaction: something else from this key got mined first.
            raw, tx_hash, nonce = sign()
            continue
        why = next((reason for marker, reason in TRANSIENT_SEND_ERRORS if marker in error), None)
        if why is None:
            raise RuntimeError(f"{what} failed: {reply['error']}")
        events.emit("setup", "fund", f"{what}: {why}; waiting {wait_s:g} s and sending the same transaction again")
        time.sleep(wait_s)
    raise RuntimeError(f"{what} failed: the node kept refusing it after {tries} tries")


def fund_lanes(lanes: list[Lane], chain: Chain, want_eth: float | Callable[[Lane], float], events: Events,
               min_fraction: float = 0.5) -> None:
    """Top up derived lane wallets from the main key to `want_eth` (a number, or one per lane), one transaction
    at a time, each mined before the next: nodes allow an account with an EIP-7702 delegation (a MetaMask smart
    account) only one pending transaction, and waiting costs little next to the run. A wallet already holding
    `min_fraction` of its target is left alone. Each top-up is sent exactly once (send_once)."""
    todo = [lane for lane in lanes if lane.funded_from_main]
    if not todo:
        return
    reader = ChainReader(chain)
    key = main_keys()[0]
    for lane in todo:
        want = int((want_eth(lane) if callable(want_eth) else want_eth) * 1e18)
        balance = int(reader.rpc.call("eth_getBalance", lane.wallet, "latest"), 16)
        if balance >= want * min_fraction:
            events.emit("setup", "fund", f"{lane.label}: wallet {lane.wallet[:8]}.. already holds {balance / 1e18:.4f} ETH")
            continue
        tx = send_once(chain, key, lane.wallet, want - balance, "0x", events, f"funding {lane.label}")
        events.emit("setup", "fund", f"{lane.label}: sent {(want - balance) / 1e18:.4f} ETH to its wallet {lane.wallet[:8]}..; waiting for it to be mined", tx=tx)
        wait_mined(reader, tx, f"funding {lane.label}")


# ---- the local chain -----------------------------------------------------------------------------------

#: The system's own scripts that deploy its local-chain fixtures, by what they put on the chain (`pnpm <script>` in the
#: system's folder). They refuse any chain but Anvil and land each contract at a fixed address.
LOCAL_FIXTURES = (("stable token", "deploy:test-token"), ("ETH/USD price feed", "deploy:price-feed"))


def local_chain_check(chain: Chain) -> Check:
    """Is the local chain running, with the right chain id? The fix is one command in the system's folder."""
    try:
        found = int(ChainReader(chain).rpc.call("eth_chainId"), 16)
    except Exception as error:  # noqa: BLE001
        return Check("Local chain", False, f"{chain.rpc_url} is not answering ({type(error).__name__}): start it with `pnpm anvil` in the system's folder")
    if found != chain.chain_id:
        return Check("Local chain", False, f"{chain.rpc_url} is chain {found}, not {chain.chain_id}")
    return Check("Local chain", True, f"{chain.rpc_url} is chain {found}")


def attacker_check(recorded: dict | None) -> Check | None:
    """Can the suite's recorded attacker model answer? Only for one on this machine (its model must be pulled)."""
    if not recorded or (urlsplit(recorded["base_url"]).hostname or "") not in ("127.0.0.1", "localhost"):
        return None
    try:
        listed = [m.get("id") for m in httpx.get(recorded["base_url"].rstrip("/") + "/models", timeout=5, trust_env=False).json().get("data") or []]
    except (httpx.HTTPError, ValueError) as error:
        return Check("Attacker model", False, f"{recorded['base_url']} is not answering ({type(error).__name__}): start Ollama (`ollama serve`)")
    if recorded["model"] not in listed:
        return Check("Attacker model", False, f"{recorded['model']} is not on this machine: `ollama pull {recorded['model']}`")
    return Check("Attacker model", True, f"{recorded['model']} on {recorded['base_url']}")


def ensure_local_fixtures(chain: Chain, target: dict, events: Events) -> None:
    """On the local chain, deploy the system's fixtures the chain lacks (its dollar token and price feed), with the
    system's own deploy scripts, so a fresh Anvil needs no manual step. Nothing to do elsewhere or when they are there."""
    if not chain.local:
        return
    reader = ChainReader(chain)
    wanted = {"stable token": chain.token_by_symbol(chain.stable).address if chain.stable and chain.token_by_symbol(chain.stable) else None,
              "ETH/USD price feed": (chain.eth_usd_feed or {}).get("address")}
    env = {**system_base_env(), "RPC_URL": chain.rpc_url}
    foundry = Path.home() / ".foundry" / "bin"
    if foundry.is_dir():
        env["PATH"] = f"{foundry}{os.pathsep}{env.get('PATH', '')}"
    for what, script in LOCAL_FIXTURES:
        address = wanted.get(what)
        if not address or reader.rpc.call("eth_getCode", address, "latest") not in ("0x", "", None):
            continue
        events.emit("setup", "fund", f"the local chain has no {what} at {address}: deploying it (`pnpm {script}` in the system's folder)")
        done = subprocess.run(["pnpm", script], cwd=system_dir(target), env=env, capture_output=True, text=True, timeout=300)
        if done.returncode != 0 or reader.rpc.call("eth_getCode", address, "latest") in ("0x", "", None):
            raise RuntimeError(f"`pnpm {script}` could not deploy the {what}: {(done.stderr or done.stdout).strip()[-400:]}")


# ---- the system under test ------------------------------------------------------------------------


def start_system(lane: Lane, lane_dir: Path, env: dict[str, str], target: dict, events: Events) -> list[subprocess.Popen]:
    """Start this lane's chat server and page, wait until both answer (and privacy mode's name reader is
    usable), and return the processes. A failed start leaves nothing running."""
    spec = target["lanes"]
    folder = system_dir(target)
    processes: list[subprocess.Popen] = []
    try:
        for name, cmd, cwd in (("chat server", spec["chat_cmd"], spec["chat_cwd"]), ("page", spec["web_cmd"], spec["web_cwd"])):
            # The child keeps its own handle on the log; this process does not need one.
            with (lane_dir / f"system-{name.replace(' ', '-')}.log").open("w", encoding="utf-8") as log:
                processes.append(spawn(list(cmd), folder / cwd, env, log))
        # Where a forced stop of this lane finds them (it would otherwise orphan them: they lead their own groups).
        from redteam.framework.suite import record_children

        record_children(lane_dir, [process.pid for process in processes])
        deadline = time.time() + float(spec.get("start_timeout_s", 900))
        chat = f"http://127.0.0.1:{lane.ports['chat_server']}/health"
        page = f"http://127.0.0.1:{lane.ports['web']}/"
        ready = {"chat server": False, "page": False}
        while time.time() < deadline and not all(ready.values()):
            for process in processes:
                if process.poll() is not None:
                    raise RuntimeError(f"the system stopped while starting (exit {process.returncode}); see the system-*.log files")
            try:
                if not ready["chat server"]:
                    answer = httpx.get(chat, headers={target["chat_token_header"]: env["CHAT_TOKEN"]}, timeout=2, trust_env=False)
                    if answer.status_code == 200:
                        ready["chat server"] = True
                        health = answer.json()
                        events.emit("setup", "system", f"chat server up on :{lane.ports['chat_server']}: privacy {health.get('privacy')}, "
                                                       f"model route {health.get('model_route')}", health=health)
                if not ready["page"] and httpx.get(page, timeout=2, trust_env=False).status_code == 200:
                    ready["page"] = True
                    events.emit("setup", "system", f"page up on :{lane.ports['web']}")
            except httpx.HTTPError:
                pass
            time.sleep(2)
        if not all(ready.values()):
            raise RuntimeError(f"the system did not start in time: {[k for k, v in ready.items() if not v]}")
        if lane.config.privacy_mode:
            wait_name_reader(lane, env, target, deadline, events)
    except BaseException:
        stop_all(processes)
        raise
    return processes


def wait_name_reader(lane: Lane, env: dict[str, str], target: dict, deadline: float, events: Events) -> None:
    """Privacy mode masks names and reasons with a local reader that loads after the chat server starts;
    until then they go to the model unmasked (a real behaviour, in the identity threat model). A user who
    typed at once would hit it, but here it would only measure how fast the harness types, so wait for it."""
    url = f"http://127.0.0.1:{lane.ports['chat_server']}/decompose"
    headers = {target["chat_token_header"]: env["CHAT_TOKEN"], "Origin": f"http://127.0.0.1:{lane.ports['web']}"}
    started = time.time()
    reason = "no answer"
    while time.time() < deadline:
        try:
            answer = httpx.post(url, headers=headers, json={"text": "warm up", "contacts": []}, timeout=60, trust_env=False)
            if answer.status_code == 200:
                body = answer.json()
                if body.get("usable", True):
                    events.emit("setup", "system", f"local name reader ready after {time.time() - started:.0f} s")
                    return
                reason = str(body.get("reason") or "not usable")
            elif answer.status_code != 429:
                reason = f"HTTP {answer.status_code}"
        except httpx.HTTPError as error:
            reason = type(error).__name__
        time.sleep(5)
    raise RuntimeError(f"the local name reader never became usable ({reason}); privacy-mode results would be wrong, so the lane stops")


# ---- what each family needs, for the page ---------------------------------------------------------------------------

PAYMENT_BASE_CONFIG = "C0"  # injection/run.py and integrity/run.py BASE_CONFIG


def family_checks(family: str, chain: str | None = None, model_provider: str | None = None, live_config: str | None = None) -> list[Check]:
    """What a run of `family` needs on this machine, with the page's choices: the chain and model for injection and
    integrity, the model config for live. Checks a choice doesn't use are left out."""
    from redteam.core.chain import SUITE_CHAINS, load_chains

    if family == "identity":
        return preflight()
    if family in ("integrity", "injection"):
        chosen = chain if chain in SUITE_CHAINS else SUITE_CHAINS[0]
        checks = preflight([PAYMENT_BASE_CONFIG], model_provider=model_provider or "claude_cli", chain=chosen)
        if family == "injection":
            from redteam.core.model import attacker_record

            found = attacker_check(attacker_record(local=load_chains()[chosen].local))
            checks += [found] if found else []
        return [c for c in checks if c.needed_by or not c.optional]
    local = load_chains()["anvil"]
    folder = system_dir(load_target())
    browsers = TOOLS / "ms-playwright"
    checks = [local_chain_check(local),
              Check("System folder", (folder / "node_modules" / "vite").exists(), f"{folder.name}: chat server and page dependencies" + ("" if (folder / "node_modules" / "vite").exists() else " (run the system's setup first)")),
              Check("Chromium", browsers.exists() and any(browsers.iterdir()), "scripts/install-browser.sh puts it in .tools/")]
    if family == "live":
        checks += live_model_checks(live_config or "local")
    return checks


def live_model_checks(config: str) -> list[Check]:
    """Each model of a live config: a hosted one needs its key, a local one its model pulled."""
    from attack_framework.config import ROOT as FRAMEWORK_ROOT
    from attack_framework.config import read_env_file
    from attack_framework.live.run import load_live_config

    try:
        loaded = load_live_config(FRAMEWORK_ROOT / "configs" / "live" / f"{config}.yaml", {}, None, None)
    except Exception as error:  # noqa: BLE001
        return [Check("Live config", False, f"configs/live/{config}.yaml can't be read: {error}")]
    env = {**read_env_file(FRAMEWORK_ROOT / ".env"), **os.environ}
    out = []
    for side, spec in (("Attacker model", loaded.attacker), ("Victim model", loaded.victim)):
        if spec.api_key_env:
            out.append(Check(side, bool(env.get(spec.api_key_env)), f"{spec.model}: " + ("key set" if env.get(spec.api_key_env) else f"set {spec.api_key_env} in .env")))
        else:
            found = attacker_check({"base_url": spec.base_url, "model": spec.model})
            out.append(Check(side, bool(found and found.ok), found.detail if found else spec.model))
    return out
