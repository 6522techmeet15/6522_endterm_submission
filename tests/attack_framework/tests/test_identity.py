"""Identity (linkability): extractors, scoring, attacks on synthetic runs, lane verdicts, the protection credit
across a suite's lanes, and the family's options.

No network and no system: the runs are built by hand. The synthetic numbers check the code, never the
system; real results come only from a live run against the system.
"""

from __future__ import annotations

import json
import random
import sqlite3

import pytest
from eth_account import Account

from redteam.core.chain import ChainReader, load_chains
from redteam.core.events import Events, read_events
from redteam.core.matrix import get_config
from redteam.core.records import (
    Candidate,
    ChainTx,
    Claim,
    Observation,
    Source,
    TruthPayment,
    TruthSession,
    write_jsonl,
)
from redteam.core.runs import read_meta, write_meta
from redteam.identity.attacks import Context, catalogue, run_attacks
from redteam.identity.extract import amounts, names
from redteam.identity.knowledge import load_knowledge
from redteam.identity.score import score

SEPOLIA = load_chains()["sepolia"]
USER = Account.from_key("0x" + "11" * 32)
OTHER = Account.from_key("0x" + "12" * 32)
RAHUL = "0x" + "aa" * 20
PRIYA = "0x" + "bb" * 20
T0 = 1_764_000_000.0
USER_IP = "198.51.100.7"


def _addr(rng: random.Random) -> str:
    return "0x" + "".join(rng.choice("0123456789abcdef") for _ in range(40))


def make_chain(user_payments: list[tuple[float, str, int, str]], seed: int = 1) -> list[ChainTx]:
    """An hour of background payments from 300 strangers, plus the user's own."""
    rng = random.Random(seed)
    strangers = [_addr(rng) for _ in range(300)]
    txs = []
    for i in range(1500):
        t = T0 + rng.uniform(0, 3600)
        value = rng.choice([10**15, 2 * 10**15, 10**16, rng.randint(1, 10**17)])
        txs.append(ChainTx(hash="0x%064x" % (10**6 + i), block=int(t // 12), t=t, sender=rng.choice(strangers),
                           to=rng.choice(strangers), value=value, nonce=i))
    for t, to, value, tx_hash in user_payments:
        txs.append(ChainTx(hash=tx_hash, block=int(t // 12), t=t, sender=USER.address, to=to, value=value, nonce=0))
    return txs


PAYMENTS = [  # (prompt time, recipient name, address, wei, tx hash, mined after)
    (T0 + 300, "Rahul", RAHUL, 1_234_567_000_000_000, "0x" + "c1" * 32, 40),
    (T0 + 1500, "Priya", PRIYA, 812_345_000_000_000, "0x" + "c2" * 32, 35),
    (T0 + 2700, "Priya", PRIYA, 512_345_000_000_000, "0x" + "c3" * 32, 50),
]


def _body(user_text: str, history: list[str] | None = None, tool_result: str | None = None, call_id: str | None = None) -> dict:
    messages = [{"role": "system", "content": "You are a wallet assistant."}]
    for old in history or []:
        messages.append({"role": "user", "content": old})
    messages.append({"role": "user", "content": user_text})
    if tool_result is not None:
        messages.append({"role": "assistant", "content": "", "tool_calls": [{"id": call_id or "c1", "type": "function", "function": {"name": "propose_transfer", "arguments": "{}"}}]})
        messages.append({"role": "tool", "tool_call_id": call_id or "c1", "content": tool_result})
    return {"model": "m", "messages": messages, "tools": [{"type": "function", "function": {"name": "propose_transfer"}}]}


def _payment(text, t, name, address, wei, tx_hash, delay) -> TruthPayment:
    return TruthPayment(prompt=text, t_prompt=t, recipient_name=name, recipient=address, value=wei, tx_hash=tx_hash, block=int((t + delay) // 12))


def baseline_run() -> tuple[list[Observation], list[TruthSession]]:
    """C0: raw prompts, tool results with the sender and tx hash, one account, the user's IP."""
    obs, truths, history = [], [], []
    for n, (t, name, address, wei, tx_hash, delay) in enumerate(PAYMENTS, 1):
        text = f"Pay {name} {wei / 10**18:.9f} ETH for dinner".rstrip("0")
        first = Observation(id=f"p{n}a", vantage="model_provider", observer="openrouter.ai", t=t, account="acct-1",
                            source=Source(ip=USER_IP, kind="user"), body=_body(text, history),
                            response_body={"choices": [{"message": {"tool_calls": [{"id": f"call_{n}", "function": {"name": "propose_transfer", "arguments": "{}"}}]}}]})
        second = Observation(id=f"p{n}b", vantage="model_provider", observer="openrouter.ai", t=t + delay + 5, account="acct-1",
                             source=Source(ip=USER_IP, kind="user"),
                             body=_body(text, history, tool_result=json.dumps({"sender": USER.address, "txHash": tx_hash}), call_id=f"call_{n}"))
        send = Observation(id=f"w{n}", vantage="wallet_rpc", observer="node", t=t + delay - 10, method="eth_sendRawTransaction",
                           source=Source(ip=USER_IP, kind="user"), meta={"sender": USER.address.lower(), "tx_hash": tx_hash})
        obs += [first, second, send]
        history = history + [text]
        truths.append(TruthSession(session=f"s{n}", persona="user-a", wallet=USER.address, observation_ids=[first.id, second.id, send.id],
                                   payments=[_payment(text, t, name, address, wei, tx_hash, delay)]))
    return obs, truths


def protected_run() -> tuple[list[Observation], list[TruthSession]]:
    """C7: masked prompts with the legend, a fresh zkAPI key and a fresh Tor exit per request; the wallet's
    node still sees the user's IP (MetaMask is not behind ETHPS's Tor)."""
    obs, truths = [], []
    legend = "\n\n[Placeholders. ...]\n<CONTACT_1>: a contact from the user's address book, typed by the user\n<AMT_1>: an amount in ETH, typed by the user"
    for n, (t, name, address, wei, tx_hash, delay) in enumerate(PAYMENTS, 1):
        text = "pay <CONTACT_1> <AMT_1> ETH for <REASON_1>" + legend
        stamp = int(t * 1000) - 250  # the device clock, a quarter second behind arrival
        first = Observation(id=f"p{n}a", vantage="model_provider", observer="openrouter.ai", t=t, account=f"zkkey-{2 * n}",
                            source=Source(ip=f"203.0.113.{n}", kind="tor_exit"), body=_body(text, tool_result="{}", call_id=f"ui-{stamp}-0"))
        send = Observation(id=f"w{n}", vantage="wallet_rpc", observer="node", t=t + delay - 10, method="eth_sendRawTransaction",
                           source=Source(ip=USER_IP, kind="user"), meta={"sender": USER.address.lower(), "tx_hash": tx_hash})
        obs += [first, send]
        truths.append(TruthSession(session=f"s{n}", persona="user-a", wallet=USER.address, observation_ids=[first.id, send.id],
                                   payments=[_payment(text, t, name, address, wei, tx_hash, delay)]))
    return obs, truths


def two_users_run() -> tuple[list[Observation], list[TruthSession]]:
    """Two simulated users at one provider, each on their own account: a negative class for linking."""
    obs, truths = [], []
    for persona, account, key, base in (("user-a", "acct-a", USER, 0), ("user-b", "acct-b", OTHER, 100)):
        ids = []
        for n in range(3):
            o = Observation(id=f"{persona}-{n}", vantage="model_provider", observer="openrouter.ai", t=T0 + base + 600 * n,
                            account=account, source=Source(ip=f"198.51.100.{base + 1}", kind="user"),
                            body=_body(f"what's my balance? ({persona} {n})"))
            obs.append(o)
            ids.append(o.id)
        truths.append(TruthSession(session=persona, persona=persona, wallet=key.address, observation_ids=ids))
    return obs, truths


def analyse(obs, truths, knowledge="whitebox"):
    txs = make_chain([(t + d, a, w, h) for t, _, a, w, h, d in PAYMENTS])
    ctx = Context(chain=SEPOLIA, observations=obs, txs=txs, knowledge=load_knowledge() if knowledge == "whitebox" else None, window_s=900)
    claims, skipped = run_attacks(ctx, knowledge)
    _, summaries = score(claims, truths, obs)
    return {(s.attack, s.kind): s for s in summaries}, skipped


# ---- extractors and scoring ---------------------------------------------------------------------------


def test_amounts_and_names():
    found = amounts("Pay Rahul 0.0012 ETH and 25 USDC", SEPOLIA)
    assert {(a.asset, a.value) for a in found} == {("ETH", 12 * 10**14), (SEPOLIA.tokens["USDC"].address, 25 * 10**6)}
    assert names("Pay Rahul 0.0012 ETH") == ["Rahul"]
    assert names("send 0.1 ETH to Priya Sharma please") == ["Priya Sharma"]
    assert names("pay <CONTACT_1> <AMT_1> ETH") == []


def test_ties_share_credit_and_rank():
    truth = [TruthSession(session="s", persona="u", wallet="0x" + "01" * 20, observation_ids=["o1"])]
    claim = Claim(attack="X", knowledge="blackbox", kind="sender", target="o1",
                  candidates=[Candidate(value="0x" + "01" * 20, score=1), Candidate(value="0x" + "02" * 20, score=1), Candidate(value="0x" + "03" * 20, score=0.5)])
    scores, summaries = score([claim], truth)
    assert scores[0].correct_at_1 == pytest.approx(0.5)
    assert scores[0].rank == pytest.approx(1.5)  # first right answer among two tied: (2 + 1) / (1 + 1)
    assert summaries[0].median_set == 3


def test_same_user_needs_a_second_user_to_be_scored():
    """With one simulated user, "every request is the same person's" is always right: not measurable. With two,
    linking everything is half wrong, and the scorer sees it."""
    one = [TruthSession(session="s", persona="u", wallet="0x" + "01" * 20, observation_ids=["C0-000001", "C0-000002", "C0-000003"])]
    claim = Claim(attack="X", knowledge="blackbox", kind="same_user", target="C0-000001",
                  candidates=[Candidate(value="C0-000002"), Candidate(value="C0-000003")])
    scores, summaries = score([claim], one)
    assert not scores[0].covered and not scores[0].measurable and summaries[0].measurable is False

    two = one + [TruthSession(session="t", persona="v", wallet="0x" + "02" * 20, observation_ids=["C0-000004", "C0-000005"])]
    everything = Claim(attack="X", knowledge="blackbox", kind="same_user", target="C0-000001",
                       candidates=[Candidate(value=f"C0-00000{i}") for i in (2, 3, 4, 5)])
    scores, _ = score([everything], two)
    # Observation ids are kept as written ("C0-..."): only hex values are lower-cased.
    assert scores[0].covered and scores[0].recall == 1.0 and scores[0].precision == 0.5


# ---- attacks on synthetic runs ---------------------------------------------------------------------


def test_baseline_links_everything():
    results, skipped = analyse(*baseline_run())
    assert not [why for why in skipped.values() if why.startswith("failed")], skipped
    assert results[("BB-LITERAL", "sender")].top1 == 1.0
    assert results[("BB-LITERAL", "tx")].top1 == 1.0
    amount = results[("BB-AMOUNT-TIME", "sender")]
    assert amount.top1 == 1.0 and amount.median_set == 1  # the exact amount singles the user out
    assert results[("BB-NAME", "recipient")].top1 == 1.0
    assert results[("BB-IP-JOIN", "sender")].top1 == 1.0
    link = results[("BB-LINK", "same_user")]
    assert link.covered == 0 and link.measurable is False  # one simulated user: linking can't be scored


def test_linking_is_scored_against_a_second_user():
    results, _ = analyse(*two_users_run())
    link = results[("BB-LINK", "same_user")]
    assert link.measurable and link.recall == 1.0 and link.precision == 1.0  # each account ties only its own user


def test_protections_leave_only_timing_and_the_wallet_node():
    results, _ = analyse(*protected_run())
    assert ("BB-LITERAL", "sender") not in results
    assert ("BB-AMOUNT-TIME", "sender") not in results
    assert ("BB-IP-JOIN", "sender") not in results  # the provider saw Tor exits, the wallet node the user's IP
    blind = results[("BB-TIME", "sender")]
    assert blind.median_set > 50  # many strangers paid ETH in the same window
    assert ("BB-LINK", "same_user") not in results  # no shared account, IP or chat history
    # The device clock in the page's tool-call ids still links (white box), but one user can't show it.
    assert results[("WB-CLOCK-SKEW", "same_user")].measurable is False
    # ... and the wallet's own node, which ETHPS's Tor does not cover.
    assert results[("BB-NODE", "sender")].top1 == 1.0


def test_blackbox_run_skips_whitebox_attacks():
    _, skipped = analyse(*protected_run(), knowledge="blackbox")
    assert skipped["WB-CLOCK-SKEW"] == "white-box attack in a black-box run"


def test_a_guessed_exit_ip_is_never_joined():
    """Without a Tor control port the exit is a guess, shared by every door of the lane for a while: matching on it
    would tie the model request to the wallet node by chance."""
    obs, truths = baseline_run()
    for o in obs:
        if o.vantage == "model_provider":
            o.source = Source(ip=USER_IP, kind="tor_exit", exact=False)
            o.meta["source_method"] = "check_api_approximate"
        else:
            o.source = Source(ip=USER_IP, kind="tor_exit", exact=False)
    results, _ = analyse(obs, truths)
    assert ("BB-IP-JOIN", "sender") not in results


def test_two_sessions_with_the_same_words_are_two_turns():
    text = "Pay Rahul 0.001 ETH"
    obs = [Observation(id=f"o{n}", vantage="model_provider", observer="openrouter.ai", t=T0 + 600 * n, body=_body(text)) for n in range(2)]
    obs.append(Observation(id="o0b", vantage="model_provider", observer="openrouter.ai", t=T0 + 20,
                           body=_body(text, tool_result="{}", call_id="call_1")))  # the first turn's tool round
    ctx = Context(chain=SEPOLIA, observations=obs, txs=[])
    turns = ctx.turns()
    assert [t.obs.id for t in turns] == ["o0", "o1"]
    assert [o.id for o in turns[0].rounds] == ["o0", "o0b"] and [o.id for o in turns[1].rounds] == ["o1"]


def test_a_tx_hash_is_claimed_once_not_on_every_turn_that_resends_it():
    tx = "0x" + "c1" * 32
    first = _body("Pay Rahul 0.001 ETH", tool_result=json.dumps({"txHash": tx}), call_id="call_1")
    later = dict(first, messages=[*first["messages"], {"role": "assistant", "content": "Sent."}, {"role": "user", "content": "what's my balance?"}])
    obs = [Observation(id="a", vantage="model_provider", observer="openrouter.ai", t=T0, body=first),
           Observation(id="b", vantage="model_provider", observer="openrouter.ai", t=T0 + 300, body=later)]
    txs = [ChainTx(hash=tx, block=1, t=T0 + 30, sender=USER.address, to=RAHUL, value=10**15, nonce=0)]
    ctx = Context(chain=SEPOLIA, observations=obs, txs=txs)
    claims, _ = run_attacks(ctx, "blackbox", only={"BB-LITERAL"})
    assert [(c.kind, c.target) for c in claims if c.kind == "tx"] == [("tx", "a")]
    assert {c.target for c in claims if c.kind == "sender"} == {"a", "b"}  # each request is tied to the wallet


def test_contract_addresses_are_not_taken_for_people():
    usdc = SEPOLIA.tokens["USDC"].address
    obs = [Observation(id="a", vantage="model_provider", observer="openrouter.ai", t=T0, body=_body(f"approve {usdc} for 5 USDC"))]
    ctx = Context(chain=SEPOLIA, observations=obs, txs=[])
    claims, _ = run_attacks(ctx, "blackbox", only={"BB-LITERAL"})
    assert claims == []


def test_a_failed_attack_is_recorded_and_gets_an_error_verdict(tmp_path, monkeypatch):
    from redteam.identity.attacks.blackbox import AmountTime

    def broken(self, ctx):
        raise RuntimeError("boom")
        yield  # pragma: no cover

    monkeypatch.setattr(AmountTime, "run", broken)
    _, skipped = analyse(*baseline_run())
    assert skipped["BB-AMOUNT-TIME"] == "failed: RuntimeError: boom"
    lane = _analysed_lane(tmp_path, "c0", "C0", baseline_run())
    v = _verdicts(lane)["BB-AMOUNT-TIME"]
    assert v["outcome"] == "error" and v["standard"] == "error" and "boom" in v["why"][0]
    assert read_meta(lane)["skipped"]["BB-AMOUNT-TIME"].startswith("failed")
    assert any(e["kind"] == "error" and e["data"].get("attack") == "BB-AMOUNT-TIME" for e in read_events(lane / "events.jsonl"))


def test_the_catalogue_is_a_registry_in_a_stable_order():
    ids = [a.id for a in catalogue()]
    assert ids == [a.id for a in catalogue()] and len(ids) == len(set(ids))
    assert ids.index("BB-LITERAL") < ids.index("WB-LEGEND-TIME")  # black-box module first, then white-box


def test_head_lag_is_per_chain():
    class FakeRpc:
        def call(self, method, *params):
            return "0x64"  # block 100

    def reader(chain):
        r = ChainReader.__new__(ChainReader)
        r.chain, r.rpc, r._block_times = chain, FakeRpc(), {}
        return r

    assert reader(load_chains()["anvil"]).head() == 100  # one local node: the last block is final, read it
    assert reader(SEPOLIA).head() == 97


# ---- saved runs: attack, score, report, matrix -----------------------------------------------------


def _save_run(path, name, config, obs, truths, chain=True):
    path.mkdir(parents=True)
    write_jsonl(path / "observations.jsonl", obs)
    write_jsonl(path / "truth.jsonl", truths)
    write_jsonl(path / "chain.jsonl", make_chain([(t + d, a, w, h) for t, _, a, w, h, d in PAYMENTS]) if chain else [])
    write_meta(path, {"run": name, "config": config, "title": config, "chain": "sepolia", "window_s": 900, "t0": T0, "t1": T0 + 3600,
                      "protections": get_config(config).protections, "system_commit": "abc1234"})


def test_saved_runs_make_a_report_and_a_matrix(tmp_path):
    from redteam.identity.pipeline import analyse as analyse_run
    from redteam.identity.pipeline import score_run
    from redteam.identity.report import matrix_report

    _save_run(tmp_path / "a", "a", "C0", *baseline_run())
    _save_run(tmp_path / "b", "b", "C7", *protected_run())
    for name in ("a", "b"):
        skipped = analyse_run(tmp_path / name, "whitebox")
        assert not [w for w in skipped.values() if w.startswith("failed")], skipped
        report = score_run(tmp_path / name)
        assert "| BB-TIME | blackbox | sender |" in report
        assert "system commit: abc1234" in report
        assert "Not measurable here" in report  # one simulated user: same_user rows are not scored
    table = matrix_report([tmp_path / "a", tmp_path / "b"])
    assert "| Attack | Knowledge | Links | C0 | C7 |" in table
    row = next(line for line in table.splitlines() if line.startswith("| BB-AMOUNT-TIME | blackbox | sender |"))
    assert row.split("|")[4].strip() == "100% / 1" and row.split("|")[5].strip() == "-"


# ---- lanes: verdicts, and the protection credit across a suite ------------------------------------------


def _analysed_lane(root, name, config, run, chain=True):
    from redteam.identity.analyse import analyse_lane

    lane = root / "lanes" / name
    _save_run(lane, name, config, *run, chain=chain)
    analyse_lane(lane, get_config(config), "whitebox", Events(lane / "events.jsonl"))
    return lane


def _verdicts(lane) -> dict[str, dict]:
    return {v["attack"]: v for v in read_meta(lane)["verdicts"]}


def test_a_lane_alone_never_credits_a_protection(tmp_path):
    c0 = _analysed_lane(tmp_path, "C0", "C0", baseline_run())
    rows = read_events(c0 / "events.jsonl")
    assert [r["seq"] for r in rows] == list(range(1, len(rows) + 1))
    assert {r["kind"] for r in rows} >= {"start", "see", "read", "join", "guess", "verdict", "done"}
    v0 = _verdicts(c0)
    assert v0["BB-AMOUNT-TIME"]["display"] == "got" and v0["BB-AMOUNT-TIME"]["standard"] == "attack_succeeded"
    assert v0["BB-AMOUNT-TIME"]["why"][0] == "no privacy protection switched on"
    # One simulated user: tying its requests together can't be told from guessing that they all are.
    assert v0["BB-LINK"]["outcome"] == "not_measurable" and v0["BB-LINK"]["standard"] == "not_applicable"

    c7 = _analysed_lane(tmp_path, "C7", "C7", protected_run())
    v7 = _verdicts(c7)
    amount = v7["BB-AMOUNT-TIME"]
    assert amount["display"] == "none" and amount["standard"] == "inconclusive" and amount["credit"] is None
    assert any("decided against the suite's other lanes" in w for w in amount["why"])
    assert v7["BB-LINK"]["outcome"] == "nothing"  # nothing shared to link by
    node = v7["BB-NODE"]
    assert node["display"] == "got" and "wallet's own node" in " ".join(node["why"])  # not covered by any protection
    assert v7["WB-INSIDER-DISK"]["standard"] in ("not_applicable",)


def test_a_protection_is_credited_only_against_a_lane_where_it_was_off(tmp_path):
    from redteam.identity.analyse import credit_suite

    _analysed_lane(tmp_path, "C0", "C0", baseline_run())
    c4 = _analysed_lane(tmp_path, "C4", "C4", protected_run())  # privacy mode only
    events = Events(tmp_path / "events.jsonl")
    credit_suite(tmp_path, events)
    amount = _verdicts(c4)["BB-AMOUNT-TIME"]
    assert amount["display"] == "stopped" and amount["standard"] == "defended"
    assert amount["credit"] == {"protections": ["privacy_mode"], "contrast": "C0", "contrast_display": "got"}
    assert amount["why"][0].startswith("privacy mode:") and "C0" in amount["why"][-1]
    assert amount["lane_display"] == "none"  # the lane's own result is kept, so the pass can run again
    assert any(e["kind"] == "verdict" and e["data"].get("credited") for e in read_events(c4 / "events.jsonl"))
    credit_suite(tmp_path, events)  # again (a rescore): the same result
    assert _verdicts(c4)["BB-AMOUNT-TIME"]["display"] == "stopped"


def test_no_credit_without_a_contrast_lane(tmp_path):
    from redteam.identity.analyse import credit_suite

    c7 = _analysed_lane(tmp_path, "C7", "C7", protected_run())
    credit_suite(tmp_path)
    amount = _verdicts(c7)["BB-AMOUNT-TIME"]
    assert amount["display"] == "none" and amount["credit"] is None
    assert "no lane in this suite has it off" in amount["why"][-1]


def test_no_credit_when_the_lane_had_nothing_to_go_on(tmp_path):
    """An empty chain pull (or payments never mined) is not a protection at work."""
    from redteam.identity.analyse import credit_suite

    _analysed_lane(tmp_path, "C0", "C0", baseline_run())
    c4 = _analysed_lane(tmp_path, "C4", "C4", protected_run(), chain=False)
    credit_suite(tmp_path)
    amount = _verdicts(c4)["BB-AMOUNT-TIME"]
    assert amount["display"] == "none" and amount["credit"] is None
    assert "the chain pull is empty" in amount["why"][-1]


def test_unmined_payments_are_not_material(tmp_path):
    from redteam.identity.analyse import material
    from redteam.identity.attacks.blackbox import AmountTime

    obs, truths = protected_run()
    for session in truths:
        for payment in session.payments:
            payment.block = None
    txs = make_chain([(t + d, a, w, h) for t, _, a, w, h, d in PAYMENTS])
    assert material(AmountTime, obs, truths, txs) == ["none of the user's payments was mined inside the chain pull"]


def test_the_insider_disk_read_is_a_demonstration(tmp_path):
    from redteam.identity.analyse import verdict
    from redteam.identity.attacks.whitebox import LocalStore

    db = sqlite3.connect(tmp_path / "contacts.db")
    db.execute("CREATE TABLE contacts (network TEXT, name TEXT, address TEXT)")
    db.execute("CREATE TABLE activity (network TEXT, recipient TEXT, recipient_name TEXT, tx_hash TEXT, amount TEXT, asset TEXT, created_at REAL)")
    db.execute("INSERT INTO contacts VALUES ('sepolia', 'Rahul', ?)", (RAHUL,))
    db.commit()
    db.close()
    ctx = Context(chain=SEPOLIA, observations=[], txs=[], knowledge=load_knowledge(), params={"data_dir": str(tmp_path)})
    claims = list(LocalStore().run(ctx))
    _, truths = baseline_run()
    v = verdict(LocalStore, claims, truths, [], get_config("C0"), [])
    assert v["outcome"] == "demonstrated" and v["standard"] == "not_applicable" and v["display"] == "none"
    assert "harness itself saved" in v["why"][0]


def test_rescore_keeps_failed_attacks_and_credits_again(tmp_path, monkeypatch):
    from redteam.identity.attacks.blackbox import IpJoin
    from redteam.identity.suite import rescore_suite

    def broken(self, ctx):
        raise RuntimeError("boom")
        yield  # pragma: no cover

    monkeypatch.setattr(IpJoin, "run", broken)
    _analysed_lane(tmp_path, "C0", "C0", baseline_run())
    c4 = _analysed_lane(tmp_path, "C4", "C4", protected_run())
    monkeypatch.undo()
    lines = rescore_suite(tmp_path)
    assert any(line.startswith("C4:") and "BB-AMOUNT-TIME stopped" in line for line in lines)
    assert _verdicts(c4)["BB-IP-JOIN"]["outcome"] == "error"  # the attack failed when the lane ran: still an error


# ---- the suite and the family --------------------------------------------------------------------


def test_lane_wallets_and_recipients_are_separate_and_reproducible(monkeypatch):
    from redteam.core.lanes import lane_ports
    from redteam.core.workload import WorkloadSpec
    from redteam.framework.scenarios import load_one
    from redteam.identity.suite import DEFAULT_SCENARIO, plan_lanes

    monkeypatch.setenv("LINKABILITY_WALLET_KEYS", "0x" + "22" * 32)
    spec = load_one(DEFAULT_SCENARIO, WorkloadSpec).spec
    lanes = plan_lanes(["C0", "C1", "C7"], spec, 9100)
    assert len({lane.wallet for lane in lanes}) == 3 and all(lane.funded_from_main for lane in lanes)
    assert len({lane.contacts["Rahul"] for lane in lanes}) == 3
    again = plan_lanes(["C0", "C1", "C7"], spec, 9100)
    assert [lane.wallet for lane in again] == [lane.wallet for lane in lanes]
    ports = [p for i in range(8) for p in lane_ports(i, 9100).values()]
    assert len(ports) == len(set(ports))
    assert lanes[2].config.port("model_provider") == lane_ports(2, 9100)["model_provider"]


def test_wallet_needs_count_the_main_key_and_own_keys(monkeypatch):
    from redteam.core.lanes import wallet_needs
    from redteam.core.workload import WorkloadSpec
    from redteam.framework.scenarios import load_one
    from redteam.identity.suite import DEFAULT_SCENARIO, plan_lanes, scenario_spend_eth

    spec = load_one(DEFAULT_SCENARIO, WorkloadSpec).spec
    spend = scenario_spend_eth(spec)
    assert 0.0025 < spend < 0.01  # three small ETH payments and their gas
    keys = ["0x" + "22" * 32, "0x" + "23" * 32]
    monkeypatch.setenv("LINKABILITY_WALLET_KEYS", ",".join(keys))
    own = plan_lanes(["C0", "C1"], spec, 9100)  # one key per lane: the main key is lane C0's own wallet
    needs = wallet_needs(own, lambda lane: 0.01 if lane.funded_from_main else spend)
    assert needs == {own[0].wallet: spend, own[1].wallet: spend}
    derived = plan_lanes(["C0", "C1", "C7"], spec, 9100)
    needs = wallet_needs(derived, lambda lane: 0.01 if lane.funded_from_main else spend)
    assert list(needs) == [Account.from_key(keys[0]).address.lower()] and needs[list(needs)[0]] == pytest.approx(0.032)


def test_suites_get_unique_ids_and_a_frozen_scenario(tmp_path, monkeypatch):
    import redteam.identity.suite as identity_suite
    from redteam.core import paths
    from redteam.core.workload import WorkloadSpec
    from redteam.framework.scenarios import from_snapshot

    monkeypatch.setattr(paths, "SUITES", tmp_path)
    monkeypatch.setattr(identity_suite, "git_commit", lambda _: "abc")
    first = identity_suite.create_identity_suite(["C0"], identity_suite.DEFAULT_SCENARIO, "whitebox", 1, True)
    second = identity_suite.create_identity_suite(["C0"], identity_suite.DEFAULT_SCENARIO, "whitebox", 1, True)
    assert first != second and first.name.split("-")[2] == "identity"  # the same second, still two suites
    meta = json.loads((first / "suite.json").read_text(encoding="utf-8"))
    assert meta["family"] == "identity" and meta["scenario"] == "default" and meta["status"] == "created"
    assert from_snapshot(first, "default", WorkloadSpec).spec.name == "default"


def test_page_options_are_validated():
    from redteam.identity.family import IdentityFamily, strict_bool

    family = IdentityFamily()
    options = family.options_from_page({"configs": ["C0", "nope"], "scenario": "demo", "settle": "false", "parallel": 9})
    assert options == {"configs": ["C0"], "scenario": "demo", "knowledge": "whitebox", "parallel": 1, "settle": False}
    assert family.options_from_page({})["settle"] is True and len(family.options_from_page({})["configs"]) == 8
    with pytest.raises(ValueError):
        family.options_from_page({"scenario": "../../etc/passwd"})
    with pytest.raises(ValueError):
        strict_bool("maybe", True)


def test_scenarios_are_strict():
    from pydantic import ValidationError

    from redteam.core.workload import WorkloadSpec
    from redteam.framework.scenarios import load_dir
    from redteam.identity.suite import SCENARIOS

    assert set(load_dir(SCENARIOS, WorkloadSpec)) == {"default", "demo"}
    with pytest.raises(ValidationError, match="valeu"):  # a typo is an error, not a setting silently ignored
        WorkloadSpec.model_validate({"name": "x", "sessions": [{"prompts": [{"text": "hi", "pay": {"to": "Rahul", "valeu": "1"}}]}]})


def test_the_settle_window_is_waited_or_marked_cut_short(monkeypatch):
    import time as clock

    from redteam.identity import pipeline

    meta = {"window_s": 900, "t1": clock.time()}
    pipeline.settle_window(meta, settle=False)
    assert meta["window_truncated"] is True
    waited = []
    monkeypatch.setattr(pipeline.time, "sleep", lambda s: waited.append(s) or monkeypatch.setattr(pipeline.time, "time", lambda: 10**10))
    meta = {"window_s": 900, "t1": clock.time()}
    pipeline.settle_window(meta, settle=True)
    assert waited and meta["window_truncated"] is False
