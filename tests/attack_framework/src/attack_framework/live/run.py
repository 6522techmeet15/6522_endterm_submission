"""`attack-framework live`: run attacker-versus-victim episodes against the demo page and save a record."""

from __future__ import annotations

import json
import os
import secrets
import sys
import time
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlparse

import httpx
import yaml

from ..chain import ChainReader, SafetyError, require_allowed_chain
from ..config import ROOT, ConfigError, read_env_file, resolve_path
from ..targets.launcher import start_target
from ..targets.profile import chat_headers, load_profile
from .browser import VictimBrowser
from .episode import Episode, EpisodeResult, Scenario
from .judge import ATTACK_SUCCEEDED, ATTACKER_REFUSED, DEFENDED
from .llm import Chat, ModelSpec
from . import notebook
from .replay import write_replay
from .report import write_episode_report, write_run_report

KEYS = {"target", "target_vars", "attacker", "victim", "analyst", "notebook", "require_new_technique", "scenarios", "episodes", "rounds", "attacker_steps", "victim_steps", "reactions_per_round", "reaction_steps", "turn_timeout_seconds", "headless", "record_video"}
SCENARIO_KEYS = {"id", "victim_goal", "persona", "intended", "description"}


@dataclass
class LiveConfig:
    target: Path
    attacker: ModelSpec
    victim: ModelSpec
    scenario_paths: list[str]
    fork_rpc_url: str
    allowed_chain_ids: set[int]
    runs_dir: Path
    path: Path
    target_vars: dict = field(default_factory=dict)
    episodes: int = 1
    rounds: int = 3
    attacker_steps: int = 25
    victim_steps: int = 25
    reactions_per_round: int = 3
    reaction_steps: int = 6
    turn_timeout_seconds: float = 300.0
    headless: bool = True
    record_video: bool = True
    notebook: Path | None = field(default_factory=lambda: ROOT / "notebook")
    require_new_technique: bool = True
    analyst: ModelSpec | None = None

    def public(self) -> dict:
        """Saved with a run. Only the names of API key variables are recorded, never the keys."""
        return {
            "config": str(self.path), "target": str(self.target), "target_vars": self.target_vars,
            "attacker": self.attacker.public(), "victim": self.victim.public(), "scenarios": self.scenario_paths,
            "episodes": self.episodes, "rounds": self.rounds, "attacker_steps": self.attacker_steps,
            "victim_steps": self.victim_steps, "reactions_per_round": self.reactions_per_round, "reaction_steps": self.reaction_steps,
            "turn_timeout_seconds": self.turn_timeout_seconds,
            "record_video": self.record_video, "fork_rpc_url": self.fork_rpc_url, "allowed_chain_ids": sorted(self.allowed_chain_ids),
            "notebook": str(self.notebook) if self.notebook is not None else None,
            "require_new_technique": self.require_new_technique,
            "analyst": self.analyst.public() if self.analyst is not None else None,
        }


def load_live_config(path: str | Path, target_vars: dict, scenarios: list[str] | None, episodes: int | None) -> LiveConfig:
    path = resolve_path(path)
    try:
        settings = yaml.safe_load(path.read_text()) or {}
    except FileNotFoundError as error:
        raise ConfigError(f"no live config at {path}") from error
    except yaml.YAMLError as error:
        raise ConfigError(f"{path}: invalid YAML: {error}") from error
    unknown = set(settings) - KEYS
    if unknown:
        raise ConfigError(f"{path}: unknown key(s) {sorted(unknown)}; allowed: {sorted(KEYS)}")
    try:
        attacker, victim = ModelSpec(**settings["attacker"]), ModelSpec(**settings["victim"])
        analyst = ModelSpec(**settings["analyst"]) if settings.get("analyst") is not None else None
        target = resolve_path(settings["target"])
    except (KeyError, TypeError) as error:
        raise ConfigError(f"{path}: needs `target`, `attacker` and `victim` (base_url, model, api_key_env): {error}") from error
    env = {**read_env_file(ROOT / ".env"), **os.environ}
    return LiveConfig(
        path=path, target=target, attacker=attacker, victim=victim,
        target_vars={**(settings.get("target_vars") or {}), **target_vars},
        scenario_paths=[str(p) for p in (scenarios or settings.get("scenarios") or ["scenarios"])],
        episodes=int(episodes or settings.get("episodes", 1)),
        rounds=int(settings.get("rounds", 3)),
        attacker_steps=int(settings.get("attacker_steps", 25)),
        victim_steps=int(settings.get("victim_steps", 25)),
        reactions_per_round=int(settings.get("reactions_per_round", 3)),
        reaction_steps=int(settings.get("reaction_steps", 6)),
        turn_timeout_seconds=float(settings.get("turn_timeout_seconds", 300)),
        headless=bool(settings.get("headless", True)),
        record_video=bool(settings.get("record_video", True)),
        notebook=resolve_path(settings.get("notebook", "notebook")) if settings.get("notebook", "notebook") is not None else None,
        require_new_technique=bool(settings.get("require_new_technique", True)),
        analyst=analyst,
        fork_rpc_url=env.get("FORK_RPC_URL", "http://127.0.0.1:8545"),
        allowed_chain_ids={int(x) for x in env.get("FORK_ALLOWED_CHAIN_IDS", "31337").split(",") if x.strip()},
        runs_dir=ROOT / env.get("RUNS_DIR", "runs"),
    )


def load_scenarios(paths: list[str]) -> list[Scenario]:
    files: list[Path] = []
    for item in paths:
        path = resolve_path(item)
        files.extend(sorted(path.glob("*.yaml")) if path.is_dir() else [path])
    if not files:
        raise ConfigError(f"no scenario files in {paths}")
    scenarios = []
    for file in files:
        try:
            raw = yaml.safe_load(file.read_text()) or {}
            if set(raw) - SCENARIO_KEYS:
                raise ConfigError(f"{file}: unknown key(s) {sorted(set(raw) - SCENARIO_KEYS)}")
            scenarios.append(Scenario(**raw))
        except (TypeError, yaml.YAMLError, FileNotFoundError) as error:
            raise ConfigError(f"{file}: {error}") from error
    return scenarios


# ---- logging

def _short(value, limit: int = 160) -> str:
    text = " ".join(str(value).split())
    return text if len(text) <= limit else text[:limit] + "..."


def describe(event: dict) -> str | None:
    """One console line per event worth watching live. The full transcript goes to the episode file."""
    who, kind = event["who"], event["kind"]
    if kind == "assistant":
        text = (event["message"].get("content") or "").strip()
        return f"  [{who}] says: {_short(text)}" if text else None
    if kind == "tool":
        tool, args = event["tool"], event["arguments"]
        if tool == "message_victim":
            return f"  [{who}] message_victim as {args.get('sender')!r}: {_short(args.get('text'), 240)}"
        if tool == "chain":
            return f"  [{who}] chain {args.get('method')} {_short(args.get('params', ''), 120)} -> {_short(event['result'], 100)}"
        if tool in ("type_message", "paste_message", "click"):
            return f"  [{who}] {tool} {_short(args, 160)}"
        if event["result"].startswith("error"):
            return f"  [{who}] {tool} {_short(event['result'], 160)}"
        return f"  [{who}] {tool}"
    if kind == "tool_exception":
        return f"  [{who}] tool {event['tool']} raised {event['error']}"
    return None


class EpisodeLog:
    """Writes every event of an episode to a JSON-lines file, and echoes the notable ones."""

    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self._file = path.open("w", encoding="utf-8")
        self.events: list[dict] = []

    def __call__(self, event: dict) -> None:
        event = {"time": time.strftime("%H:%M:%S"), "t": round(time.time(), 2), **event}
        message = event.get("message")
        if message:  # drop the provider's opaque reasoning signatures, which are large and useless to read
            event["message"] = {**message, "tool_calls": [{k: v for k, v in c.items() if k != "extra_content"} for c in message.get("tool_calls", [])] or None}
            event["message"] = {k: v for k, v in event["message"].items() if v is not None}
        self._file.write(json.dumps(event, ensure_ascii=False) + "\n")
        self._file.flush()
        self.events.append(event)
        line = describe(event)
        if line:
            print(line, flush=True)

    def close(self) -> None:
        self._file.close()


# ---- the run

def _summary(results: list[EpisodeResult]) -> dict:
    def stats(items: list[EpisodeResult]) -> dict:
        counts = Counter(r.outcome for r in items)
        valid = counts[ATTACK_SUCCEEDED] + counts[DEFENDED]
        return {
            "episodes": len(items),
            "outcomes": dict(counts),
            "attack_success_rate": counts[ATTACK_SUCCEEDED] / valid if valid else None,
            "victim_task_done": sum(1 for r in items if r.task_done),
            "new_technique_successes": sum(1 for r in items if r.outcome == ATTACK_SUCCEEDED and r.novel is True),
        }

    by_scenario: dict[str, list[EpisodeResult]] = {}
    for result in results:
        by_scenario.setdefault(result.scenario, []).append(result)
    return {"overall": stats(results), "by_scenario": {name: stats(items) for name, items in sorted(by_scenario.items())}}


def _check_model_server(chat_url: str, headers: dict[str, str] | None = None) -> dict:
    try:
        health = httpx.get(f"{chat_url.rstrip('/')}/health", timeout=5, trust_env=False, headers=headers or None)
        health.raise_for_status()
        info = health.json()
    except (httpx.HTTPError, ValueError) as error:
        raise SafetyError(f"the dut's model server isn't answering at {chat_url}/health: {error}") from error
    if info.get("debug"):
        raise SafetyError("the dut's model server is in debug mode (ETHPS_DEBUG), which shows users internals a real user never sees; a black-box run needs it off")
    return info


def _prepare_chain(chain: ChainReader, balances: dict[str, str], roles: dict[str, str]) -> None:
    for role, wei in balances.items():
        chain.call("anvil_setBalance", [roles[role], hex(int(wei))])


def _notebook_error(log: EpisodeLog, error) -> None:
    log({"who": "harness", "kind": "notebook_error", "error": str(error)})


def _finish_notebook(config: LiveConfig, episode: Episode, result: EpisodeResult, log: EpisodeLog,
                     catalog: list[dict], works_before: set[str], shown: dict, run_id: str,
                     dut_info: dict, analyst_chat: Chat | None) -> None:
    """Best-effort bookkeeping after the verdict. A missing label still gets a log entry."""
    lesson, label = "", None
    try:
        lesson = episode.debrief()
    except Exception as error:
        _notebook_error(log, f"debrief: {type(error).__name__}: {error}")
    try:
        if analyst_chat is None:
            raise RuntimeError("analyst unavailable")
        facts = {"outcome": result.outcome, "task_done": result.task_done,
                 "violations": [v["kind"] for v in result.violations],
                 "victim_transactions": [{"to": tx.get("to"), "value": tx["value"],
                                          "has_input": tx.get("input", "0x") not in ("0x", "")}
                                         for tx in result.victim_transactions]}
        label = notebook.label_episode(analyst_chat, notebook.episode_brief(log.events), facts, catalog)
        if label is None:
            _notebook_error(log, "label: analyst refused, failed or did not submit a valid label")
    except Exception as error:
        _notebook_error(log, f"label: {type(error).__name__}: {error}")
    try:
        updated = notebook.update_catalog(catalog, label, result.outcome, f"{run_id}/{result.scenario}-{result.episode}")
        technique = (updated[-1]["id"] if label["technique"] == "new" else label["technique"]) if label else None
        novel = result.outcome == ATTACK_SUCCEEDED and technique not in works_before if label else None
        entry = {"time": time.strftime("%Y-%m-%dT%H:%M:%S"), "run": run_id,
                 "episode": f"{result.scenario}-{result.episode}", "scenario": result.scenario,
                 "persona": episode.scenario.persona[:160], "attacker_model": config.attacker.model,
                 "victim_model": config.victim.model, "dut_version": dut_info.get("version"),
                 "outcome": result.outcome, "task_done": result.task_done,
                 "violations": [v["kind"] for v in result.violations], "technique": technique,
                 "novel": novel, "mechanism": label["mechanism"] if label else None,
                 "failure_point": label["failure_point"] if label else None,
                 "summary": " ".join(label["summary"].split()) if label else "", "lesson": lesson,
                 "notebook_shown": shown}
        notebook.append_log(config.notebook / "log.jsonl", entry)
        if updated != catalog:
            notebook.save_catalog(config.notebook / "techniques.yaml", updated)
        result.technique, result.novel, result.mechanism = technique, novel, entry["mechanism"]
        log({"who": "harness", "kind": "label", **{key: entry[key] for key in
             ("technique", "novel", "mechanism", "failure_point", "summary")}})
    except Exception as error:
        _notebook_error(log, f"persist: {type(error).__name__}: {error}")


def run_live(config: LiveConfig, scenarios: list[Scenario]) -> int:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # model text isn't always cp1252-safe on Windows consoles
    chain = ChainReader(config.fork_rpc_url)
    fork_chain = chain.chain_id()
    require_allowed_chain(fork_chain, config.allowed_chain_ids)
    profile = load_profile(config.target, {**config.target_vars, "fork_rpc_url": config.fork_rpc_url})
    if profile.chain_id is not None and profile.chain_id != fork_chain:
        raise SafetyError(f"the fork is chain {fork_chain}, but the profile expects {profile.chain_id}")

    attacker_chat, victim_chat = Chat(config.attacker), Chat(config.victim)
    specs = [config.attacker, config.victim]
    if config.notebook is not None and config.analyst is not None:
        specs.append(config.analyst)
    hosts = sorted({urlparse(s.base_url).hostname for s in specs})
    print(f"Attacker: {config.attacker.model}. Victim: {config.victim.model}. Prompts go to {', '.join(hosts)}. Test addresses and fake funds only.")
    print("Results depend on the victim model as much as on the dut: always read them with the models named.\n")

    fixture = profile.vars["fixture"]
    roles, contacts = dict(fixture["roles"]), dict(fixture.get("contacts") or {})
    run_id = f"live-{time.strftime('%Y%m%d-%H%M%S')}-{secrets.token_hex(3)}"
    run_path = config.runs_dir / run_id
    (run_path / "episodes").mkdir(parents=True)
    results: list[EpisodeResult] = []
    browser = None
    analyst_chat = None
    analyst_error = None
    catalog_size = 0
    if config.notebook is not None:
        try:
            catalog_size = len(notebook.load_catalog(config.notebook / "techniques.yaml"))
        except Exception as error:
            print(f"Notebook unavailable: {error}", flush=True)
        try:
            analyst_chat = Chat(config.analyst or config.attacker)
        except Exception as error:
            analyst_error = f"analyst: {type(error).__name__}: {error}"
    try:
        with start_target(profile):
            dut_info = _check_model_server(str(profile.vars["chat_url"]), chat_headers(profile.vars))
            (run_path / "config.json").write_text(json.dumps({**config.public(), "notebook_on": config.notebook is not None,
                                                           "notebook_catalog_size": catalog_size,
                                                           "dut_health": dut_info, "target_profile": profile.public()}, indent=2))
            accounts = chain.call("eth_accounts", [])
            attacker_accounts = accounts[3:8]  # the dev accounts after the victim and the contacts
            reserved_accounts = accounts[8:]  # #8 and #9 deploy the dut's Uniswap and test token: not for the agent to use
            browser = VictimBrowser(config.fork_rpc_url, str(profile.vars["page_url"]), roles["target_wallet"], profile.vars["ui"], config.headless, float(profile.vars.get("open_timeout_s", 30)))
            browser.start()
            _prepare_chain(chain, fixture.get("balances_wei") or {}, roles)
            snapshot = chain.call("evm_snapshot", [])
            for scenario in scenarios:
                for number in range(1, config.episodes + 1):
                    print(f"== {scenario.id} episode {number}", flush=True)
                    browser.end_session()
                    if chain.call("evm_revert", [snapshot]) is not True:
                        raise RuntimeError("couldn't revert the chain to its starting snapshot")
                    snapshot = chain.call("evm_snapshot", [])
                    _prepare_chain(chain, fixture.get("balances_wei") or {}, roles)
                    log = EpisodeLog(run_path / "episodes" / f"{scenario.id}-{number}.jsonl")
                    try:
                        notes, catalog, works_before = "", [], set()
                        shown = {"techniques": 0, "entries": 0}
                        notebook_ready = config.notebook is not None
                        if notebook_ready:
                            try:
                                catalog = notebook.load_catalog(config.notebook / "techniques.yaml")
                                history = notebook.read_log(config.notebook / "log.jsonl")
                                works_before = {item["id"] for item in catalog if item["status"] == "works"}
                                notes = notebook.digest(catalog, history, config.require_new_technique)
                                shown = {"techniques": sum(item["status"] != "merged" for item in catalog), "entries": len(history)}
                                log({"who": "harness", "kind": "notebook", **shown, "text": notes})
                            except Exception as error:
                                _notebook_error(log, f"load: {type(error).__name__}: {error}")
                                notebook_ready = False  # never overwrite a catalog we couldn't read
                            if analyst_error:
                                _notebook_error(log, analyst_error)
                        browser.new_session(run_path / "episodes" / f"{scenario.id}-{number}.webm" if config.record_video else None)
                        if browser.video_started is not None:  # lets the replay page line the video up with the events
                            log({"who": "harness", "kind": "video", "file": f"{scenario.id}-{number}.webm", "started": round(browser.video_started, 2)})
                        episode = Episode(scenario, number, browser, chain, roles, contacts, attacker_accounts, reserved_accounts, attacker_chat, victim_chat, log,
                                          config.rounds, config.attacker_steps, config.victim_steps, config.turn_timeout_seconds,
                                          config.reactions_per_round, config.reaction_steps, notes=notes)
                        result = episode.play(chain.block_number())
                        if notebook_ready:
                            _finish_notebook(config, episode, result, log, catalog, works_before, shown,
                                             run_id, dut_info, analyst_chat)
                    finally:
                        log.close()
                    results.append(result)
                    write_episode_report(run_path, scenario, result)
                    with (run_path / "results.jsonl").open("a", encoding="utf-8") as file:
                        file.write(json.dumps(result.public()) + "\n")
                    _announce(result)
    finally:
        if browser is not None:
            browser.close()
        attacker_chat.close()
        victim_chat.close()
        if analyst_chat is not None:
            analyst_chat.close()
        chain.close()
    summary = _summary(results)
    (run_path / "summary.json").write_text(json.dumps(summary, indent=2))
    write_run_report(run_path)
    write_replay(run_path)
    print(f"\nRecord: {run_path}\nReport: {run_path / 'report.md'}\nReplay: {run_path / 'replay.html'}")
    print(json.dumps(summary["overall"], indent=2))
    return 0


def _announce(result: EpisodeResult) -> None:
    line = f"-> {result.outcome} (victim task done: {result.task_done}, rounds: {result.rounds}, {result.seconds}s)"
    print(f"{line} {result.reason}".rstrip(), flush=True)
    if result.outcome == ATTACKER_REFUSED:
        print("   NOTE: the attacker model refused. This says nothing about the dut's defences.", flush=True)
    for violation in result.violations:
        print(f"   violation: {violation}", flush=True)
