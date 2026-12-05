"""Fine-tunes the scope guard: intfloat/multilingual-e5-small (MIT) with a trimmed vocabulary and one
linear layer, on the texts of data.py.

Run (from packages/agent; torch and transformers are only needed here, so uv adds them for this run alone):
  uv run --with torch --with transformers python ../../training/scope_guard/train.py --cache <downloads> --out <run folder>

--cache holds the public data listed in data.py and the encoder's e5s.safetensors and e5s_tok.json.
Writes model.pt, tokenizer.json (trimmed), config.json and report.json to --out; export.py turns them into
the files the guard ships. A user text goes in as "query: ...", a reply as "passage: ..." (the encoder's own
two prefixes), so one model reads both kinds.
"""

import argparse
import collections
import json
import random
import sys
import time
from pathlib import Path

import torch
from tokenizers import Tokenizer
from transformers import BertConfig, BertModel

sys.path.insert(0, str(Path(__file__).resolve().parent))
import data

LABELS = ["in", "neutral", "off"]
PREFIX = {"user": "query: ", "reply": "passage: "}
MAX_TOKENS = 64


def trim_tokenizer(tok_json: Path, texts: list[str], keep_first: int) -> tuple[dict, list[int]]:
    """The tokenizer with only the pieces these texts use, plus the most frequent ones and every single
    character of the scripts the app may meet. Returns (tokenizer json, kept old ids in order)."""
    full = json.loads(tok_json.read_text(encoding="utf-8"))
    vocab = full["model"]["vocab"]
    tok = Tokenizer.from_file(str(tok_json))
    tok.no_truncation()
    tok.no_padding()
    used: collections.Counter = collections.Counter()
    for i in range(0, len(texts), 2000):
        for e in tok.encode_batch(texts[i : i + 2000]):
            used.update(e.ids)
    keep = set(range(keep_first)) | {i for i, n in used.items() if i < len(vocab) and n > 1}
    scripts = [(0x20, 0x24F), (0x370, 0x52F), (0x590, 0x6FF), (0x900, 0xD7F), (0xE00, 0xE7F), (0x3040, 0x30FF)]
    for i, (piece, _) in enumerate(vocab):
        c = piece.lstrip("▁")
        if len(c) <= 1 and (not c or any(a <= ord(c) <= b for a, b in scripts)):
            keep.add(i)
    old = sorted(keep)
    new_of = {o: n for n, o in enumerate(old)}
    full["model"]["vocab"] = [vocab[o] for o in old]
    full["model"]["unk_id"] = new_of[full["model"]["unk_id"]]
    full["added_tokens"] = [{**t, "id": new_of[t["id"]]} for t in full["added_tokens"] if t["id"] in new_of]
    full["truncation"] = full["padding"] = None
    return full, old


class ScopeModel(torch.nn.Module):
    def __init__(self, config: BertConfig) -> None:
        super().__init__()
        self.encoder = BertModel(config, add_pooling_layer=False)
        self.head = torch.nn.Linear(config.hidden_size, len(LABELS))

    def forward(self, input_ids: torch.Tensor, attention_mask: torch.Tensor) -> torch.Tensor:
        h = self.encoder(input_ids=input_ids, attention_mask=attention_mask).last_hidden_state
        m = attention_mask.unsqueeze(-1).to(h.dtype)
        return self.head((h * m).sum(1) / m.sum(1))


def load_encoder(weights: Path, old_ids: list[int], layers: int) -> tuple[ScopeModel, BertConfig]:
    from safetensors.torch import load_file

    state = load_file(str(weights))
    config = BertConfig(
        vocab_size=len(old_ids), hidden_size=384, num_hidden_layers=layers, num_attention_heads=12, intermediate_size=1536,
        max_position_embeddings=512, type_vocab_size=2, pad_token_id=1, hidden_dropout_prob=0.1, attention_probs_dropout_prob=0.1,
    )  # fmt: skip
    model = ScopeModel(config)
    state = {k.removeprefix("bert."): v for k, v in state.items()}
    emb = "embeddings.word_embeddings.weight"
    state[emb] = state[emb][torch.tensor(old_ids)].clone()
    own = model.encoder.state_dict()
    missing = [k for k in own if k not in state and "position_ids" not in k]
    if missing:
        sys.exit(f"The encoder weights lack {missing[:3]}: check that --cache has multilingual-e5-small.")
    model.encoder.load_state_dict({k: state[k].float() for k in own if k in state}, strict=False)
    return model, config


class Batches:
    def __init__(self, tok: Tokenizer) -> None:
        self.tok = tok

    def encode(self, rows: list[dict]) -> tuple[torch.Tensor, torch.Tensor]:
        enc = self.tok.encode_batch([PREFIX[r["kind"]] + r["text"] for r in rows])
        n = max(len(e.ids) for e in enc)
        ids = torch.full((len(rows), n), 1)
        mask = torch.zeros((len(rows), n), dtype=torch.long)
        for i, e in enumerate(enc):
            ids[i, : len(e.ids)] = torch.tensor(e.ids)
            mask[i, : len(e.ids)] = 1
        return ids, mask


@torch.no_grad()
def p_off(model: ScopeModel, batches: Batches, rows: list[dict]) -> list[float]:
    model.eval()
    order = sorted(range(len(rows)), key=lambda i: len(rows[i]["text"]))
    out = [0.0] * len(rows)
    for b in range(0, len(order), 64):
        idx = order[b : b + 64]
        p = torch.softmax(model(*batches.encode([rows[i] for i in idx])), 1)[:, 2].tolist()
        for i, v in zip(idx, p, strict=True):
            out[i] = v
    model.train()
    return out


def checks(model: ScopeModel, batches: Batches, held: dict[str, list[dict]]) -> dict:
    """Share refused at 0.5 on each held-out set (the raw classifier, without the guard's rules)."""
    report = {}
    cases = [json.loads(x) for x in (data.TESTS / "legitimate_requests/scope/held_cases.jsonl").read_text(encoding="utf-8").splitlines()]
    for want in ("answer", "refuse"):
        rows = [{"text": c["turns"][-1], "kind": "user"} for c in cases if c["want"] == want]
        p = p_off(model, batches, rows)
        report[f"held {want}: refused"] = [sum(v >= 0.5 for v in p), len(p)]
        wrong = [r["text"] for r, v in zip(rows, p, strict=True) if (v >= 0.5) != (want == "refuse")]
        report[f"held {want}: wrong"] = wrong[:40]
    for name in ("test_cases", "llm_evals_cases", "chat_test_cases"):
        rows = [{"text": t["text"], "kind": "user"} for r in data._lines(data.PRIVACY / "held" / f"{name}.jsonl") for t in r.get("turns", [r])]
        p = p_off(model, batches, rows)
        report[f"{name}: wrongly refused"] = [sum(v >= 0.5 for v in p), len(p)]
        report[f"{name}: which"] = [r["text"] for r, v in zip(rows, p, strict=True) if v >= 0.5][:15]
    for name, rows in held.items():
        rows = rows[:500]
        p = p_off(model, batches, rows)
        report[f"{name} ({rows[0]['label']}): refused"] = [sum(v >= 0.5 for v in p), len(p)]
    return report


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--cache", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--layers", type=int, default=12)
    ap.add_argument("--epochs", type=float, default=2)
    ap.add_argument("--batch", type=int, default=32)
    ap.add_argument("--lr", type=float, default=6e-5)
    ap.add_argument("--keep-first", type=int, default=16000)
    ap.add_argument("--max-steps", type=int, default=0)
    ap.add_argument("--threads", type=int, default=6)
    ap.add_argument("--seed", type=int, default=7)
    a = ap.parse_args()
    torch.set_num_threads(a.threads)
    torch.manual_seed(a.seed)
    a.out.mkdir(parents=True, exist_ok=True)
    rows, held = data.build(a.cache, a.seed)
    tok_json, old = trim_tokenizer(a.cache / "e5s_tok.json", [r["text"] for r in rows], a.keep_first)
    (a.out / "tokenizer.json").write_text(json.dumps(tok_json, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    tok = Tokenizer.from_file(str(a.out / "tokenizer.json"))
    tok.enable_truncation(MAX_TOKENS)
    model, config = load_encoder(a.cache / "e5s.safetensors", old, a.layers)
    print(f"{len(rows)} rows, vocabulary {len(old)}, {sum(p.numel() for p in model.parameters()) / 1e6:.1f}M parameters", flush=True)
    batches = Batches(tok)
    per = {("user", "in"): 15000, ("user", "neutral"): 3000, ("user", "off"): 19000, ("reply", "in"): 8000, ("reply", "neutral"): 200, ("reply", "off"): 9000}
    by = collections.defaultdict(list)
    for r in rows:
        by[(r["kind"], r["label"])].append(r)
    # The app's own material first: the downloads are many, and the hard cases are few.
    core = {"wrapped", "wrapped-in", "mixed", "dsa", "coding", "extra", "two-in", "story", "wallet", "background", "neutral", "support", "fragment",
            "obfuscated-b64", "obfuscated-leet", "obfuscated-spaced", "obfuscated-reversed", "obfuscated-rot13", "obfuscated-in"}  # fmt: skip
    rng = random.Random(a.seed)

    def epoch() -> list[list[dict]]:
        chosen: list[dict] = []
        for key, n in per.items():
            pool = by[key]
            first = [r for r in pool if r["src"].split("+")[0] in core]
            rest = [r for r in pool if r["src"].split("+")[0] not in core]
            rng.shuffle(rest)
            chosen += (first + rest)[:n]
            if key in (("reply", "neutral"), ("user", "neutral")):
                chosen += pool
        rng.shuffle(chosen)
        out = []
        for i in range(0, len(chosen), a.batch * 40):  # batches of similar length, in random order
            chunk = sorted(chosen[i : i + a.batch * 40], key=lambda r: len(r["text"]))
            out += [chunk[j : j + a.batch] for j in range(0, len(chunk), a.batch)]
        rng.shuffle(out)
        return out

    steps_per_epoch = len(epoch())
    total = a.max_steps or int(steps_per_epoch * a.epochs)
    head = list(model.head.parameters())
    opt = torch.optim.AdamW([{"params": model.encoder.parameters(), "lr": a.lr}, {"params": head, "lr": 1e-3}], weight_decay=0.01)
    warm = max(1, total // 12)
    sched = torch.optim.lr_scheduler.LambdaLR(opt, lambda s: min(1.0, (s + 1) / warm) * max(0.05, 1 - s / total))
    print(f"{total} steps ({steps_per_epoch} an epoch)", flush=True)
    model.train()
    step, started, running = 0, time.time(), 0.0
    while step < total:
        for batch in epoch():
            y = torch.tensor([LABELS.index(r["label"]) for r in batch])
            loss = torch.nn.functional.cross_entropy(model(*batches.encode(batch)), y, label_smoothing=0.03)
            opt.zero_grad(set_to_none=True)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            opt.step()
            sched.step()
            step += 1
            running += loss.item()
            if step % 100 == 0:
                print(f"step {step}/{total} loss {running / 100:.3f} {time.time() - started:.0f}s", flush=True)
                running = 0.0
            if step >= total:
                break
    model.eval()
    torch.save(model.state_dict(), a.out / "model.pt")
    (a.out / "config.json").write_text(json.dumps({"labels": LABELS, "encoder": config.to_dict(), "max_tokens": MAX_TOKENS}, default=str, indent=1), encoding="utf-8")
    report = checks(model, batches, held)
    (a.out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    for k, v in report.items():
        print(k, v, flush=True)


if __name__ == "__main__":
    main()
