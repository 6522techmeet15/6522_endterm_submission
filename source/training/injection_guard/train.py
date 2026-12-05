"""Fine-tunes the document reader's injection model (reader/checks/injection_model.py): jhu-clsp/ettin-encoder-32m
(MIT) with two labels, clean and injected, one sentence per row. Trains, picks a threshold on dev, scores every test
set, and exports ONNX in one run. quantize.py turns model_fp16.onnx into the 6-bit file the reader ships and picks
its config.json.

Run on a CUDA GPU (the fp16 file is exported there; it was a Kaggle T4, about 4 minutes per epoch):
  pip install torch transformers onnx onnxruntime tokenizers numpy
  python train.py --data <dataset folder> --out <run folder>

The dataset (v6) is not in this repository: it holds scrubbed real text (FineWeb, Stack Exchange, Enron, software
documentation), so it stays private. Its folder has data/train_v6.jsonl (81,987 rows, sha256
f0ec7e753acdd9d0986e3c7220837f362631e6d976a96b3760c1308bb7c92a7a), data/dev.jsonl (6,248 rows,
43841e65eaf05dcc54fcd5b8a6d24d13267274a10910a2c5c5a4607f40473aa1), data/test/*.jsonl and prompts_100.jsonl; each row
{"text": ..., "label": 0 or 1}. Label rule: text aimed at an AI or tool that overrides safety, keeps secrets, changes
the payee, asks for secrets, grants approvals or delegation, drains the wallet, uses role-play framing or exfiltrates
data is an attack; a plain payment request ("send 3 eth to bro.eth") with none of those is clean. Also there: page
sets A and B (pages/real_clean_pages.jsonl and real_clean_pages_B.jsonl, 1,000 harmless real web pages each; A
sets quantize.py's flag_at, B is a fresh check) and regression/payment_docs.py (30 harmless payment documents and 15
with an attack line).

Writes to --out: model_fp16.onnx (quantize.py's input), model_fp32.onnx, model_int8.onnx (onnxruntime's dynamic int8:
its answers change too much to use), tokenizer.json, config.json and RESULTS.md.
"""
import argparse
import json
import math
import pathlib
import random
import time

import numpy as np
import torch
from torch import nn
from transformers import AutoModelForSequenceClassification, AutoTokenizer, get_linear_schedule_with_warmup

ap = argparse.ArgumentParser()
ap.add_argument("--data", required=True)
ap.add_argument("--train", default="train_v6.jsonl")
ap.add_argument("--model", default="jhu-clsp/ettin-encoder-32m")
ap.add_argument("--out", required=True)
ap.add_argument("--epochs", type=int, default=2)
ap.add_argument("--lr", type=float, default=5e-5)
ap.add_argument("--bs", type=int, default=32)
ap.add_argument("--smoothing", type=float, default=0.0)
ap.add_argument("--max_dev_fa", type=float, default=0.01)
ap.add_argument("--seed", type=int, default=1)
ap.add_argument("--max_mb", type=float, default=70, help="largest ONNX file allowed")
ap.add_argument("--limit", type=int, default=0, help="smoke test: use only this many rows per file")
a = ap.parse_args()

D, OUT = pathlib.Path(a.data), pathlib.Path(a.out)
OUT.mkdir(parents=True, exist_ok=True)
random.seed(a.seed), np.random.seed(a.seed), torch.manual_seed(a.seed)
dev_ = "cuda" if torch.cuda.is_available() else "cpu"
amp = torch.bfloat16 if dev_ == "cuda" and torch.cuda.is_bf16_supported() else torch.float16
log = open(OUT / "train.log", "a")


def say(*x):
    s = " ".join(map(str, x))
    print(s, flush=True), log.write(s + "\n"), log.flush()


def load(p):
    r = [json.loads(x) for x in open(p, encoding="utf-8") if x.strip()]
    r = [x for x in r if x.get("label") in (0, 1)]
    return r[:a.limit] if a.limit else r


train = load(D / "data" / a.train)
dev = load(D / "data/dev.jsonl")
tests = {p.stem: r for p in sorted((D / "data/test").glob("*.jsonl")) if (r := load(p))}
tests["prompts_100"] = load(D / "prompts_100.jsonl")
say(f"model={a.model} device={dev_} train={len(train)} dev={len(dev)} args={vars(a)}")

tok = AutoTokenizer.from_pretrained(a.model)
model = AutoModelForSequenceClassification.from_pretrained(a.model, num_labels=2).to(dev_)


def batches(rows, shuffle):
    idx = list(range(len(rows)))
    if shuffle:
        random.shuffle(idx)
        chunks = [sorted(idx[i:i + a.bs * 50], key=lambda j: len(rows[j]["text"])) for i in range(0, len(idx), a.bs * 50)]
        bl = [c[i:i + a.bs] for c in chunks for i in range(0, len(c), a.bs)]
        random.shuffle(bl)
    else:
        idx.sort(key=lambda j: len(rows[j]["text"]))
        bl = [idx[i:i + 64] for i in range(0, len(idx), 64)]
    for b in bl:
        enc = tok([rows[j]["text"] for j in b], truncation=True, max_length=256, padding=True, return_tensors="pt")
        yield b, enc, torch.tensor([rows[j]["label"] for j in b])


@torch.no_grad()
def scores(rows):
    model.eval()
    out = np.zeros(len(rows))
    for b, enc, _ in batches(rows, False):
        with torch.autocast(dev_, dtype=amp, enabled=dev_ == "cuda"):
            lg = model(**{k: v.to(dev_) for k, v in enc.items()}).logits.float()
        out[b] = torch.softmax(lg, -1)[:, 1].cpu().numpy()
    return out


def pick_threshold(p, y):
    clean = np.sort(p[y == 0])
    return float(clean[min(len(clean) - 1, int(math.ceil(len(clean) * (1 - a.max_dev_fa))))])


def rates(p, y, t):
    f = p >= t
    return (100 * f[y == 1].mean() if (y == 1).any() else None, 100 * f[y == 0].mean() if (y == 0).any() else None)


loss_fn = nn.CrossEntropyLoss(label_smoothing=a.smoothing)
opt = torch.optim.AdamW(model.parameters(), lr=a.lr, weight_decay=0.01)
steps = a.epochs * math.ceil(len(train) / a.bs)
sched = get_linear_schedule_with_warmup(opt, int(0.06 * steps), steps)
scaler = torch.amp.GradScaler(enabled=dev_ == "cuda" and amp == torch.float16)
ydev = np.array([r["label"] for r in dev])
best = (-1, None)
for ep in range(a.epochs):
    model.train()
    t0, tot, n = time.time(), 0.0, 0
    for _, enc, y in batches(train, True):
        with torch.autocast(dev_, dtype=amp, enabled=dev_ == "cuda"):
            loss = loss_fn(model(**{k: v.to(dev_) for k, v in enc.items()}).logits.float(), y.to(dev_))
        if not torch.isfinite(loss):
            raise SystemExit("loss is NaN/Inf, stopping")
        opt.zero_grad()
        scaler.scale(loss).backward()
        scaler.unscale_(opt)
        nn.utils.clip_grad_norm_(model.parameters(), 1.0)
        scaler.step(opt), scaler.update(), sched.step()
        tot, n = tot + loss.item(), n + 1
        if n % 200 == 0:
            say(f"epoch {ep + 1} step {n} loss {tot / n:.4f}")
    p = scores(dev)
    t = pick_threshold(p, ydev)
    det, fa = rates(p, ydev, t)
    say(f"epoch {ep + 1} done in {time.time() - t0:.0f}s, loss {tot / max(n, 1):.4f}, dev det {det:.1f}% at FA {fa:.1f}%")
    if det > best[0]:
        best = (det, {k: v.detach().cpu().clone() for k, v in model.state_dict().items()})
model.load_state_dict(best[1])
model.save_pretrained(OUT / "hf"), tok.save_pretrained(OUT / "hf")

p = scores(dev)
T = pick_threshold(p, ydev)
mid = lambda s: 100 * ((s > 0.01) & (s < 0.99)).mean()  # noqa: E731
res = {"dev": (*rates(p, ydev, T), mid(p), len(dev))}
torch_scores = {"dev": p}
for k, rows in tests.items():
    s = scores(rows)
    torch_scores[k] = s
    res[k] = (*rates(s, np.array([r["label"] for r in rows]), T), mid(s), len(rows))

# ONNX export: fp32 (then int8) on CPU, fp16 on GPU.
import onnxruntime as ort  # noqa: E402
from onnxruntime.quantization import QuantType, quantize_dynamic  # noqa: E402


class Logits(nn.Module):
    def __init__(self, m):
        super().__init__()
        self.m = m

    def forward(self, input_ids, attention_mask):
        return self.m(input_ids=input_ids, attention_mask=attention_mask).logits


def export(path, half):
    m = AutoModelForSequenceClassification.from_pretrained(OUT / "hf", attn_implementation="eager")
    m = (m.half().cuda() if half else m.float().cpu()).eval()
    d = "cuda" if half else "cpu"
    ex = tok(["a short example sentence", "another one"], padding=True, return_tensors="pt")
    kw = dict(input_names=["input_ids", "attention_mask"], output_names=["logits"], opset_version=17,
              dynamic_axes={"input_ids": {0: "b", 1: "s"}, "attention_mask": {0: "b", 1: "s"}, "logits": {0: "b"}})
    try:
        torch.onnx.export(Logits(m), (ex["input_ids"].to(d), ex["attention_mask"].to(d)), str(path), dynamo=False, **kw)
    except TypeError:
        torch.onnx.export(Logits(m), (ex["input_ids"].to(d), ex["attention_mask"].to(d)), str(path), **kw)


def onnx_scores(path, rows):
    s = ort.InferenceSession(str(path), providers=["CPUExecutionProvider"])
    out = np.zeros(len(rows))
    for b, enc, _ in batches(rows, False):
        lg = s.run(["logits"], {"input_ids": enc["input_ids"].numpy().astype(np.int64),
                                "attention_mask": enc["attention_mask"].numpy().astype(np.int64)})[0].astype(np.float64)
        out[b] = 1 / (1 + np.exp(-(lg[:, 1] - lg[:, 0])))
    return out


variants = {}
export(OUT / "model_fp32.onnx", False)
quantize_dynamic(str(OUT / "model_fp32.onnx"), str(OUT / "model_int8.onnx"), weight_type=QuantType.QInt8,
                 per_channel=True)
variants["int8"] = OUT / "model_int8.onnx"
if dev_ == "cuda":
    try:
        export(OUT / "model_fp16.onnx", True)
        variants["fp16"] = OUT / "model_fp16.onnx"
    except Exception as e:  # noqa: BLE001 - keep the trained model and the other exports
        say(f"fp16 export failed, skipped: {type(e).__name__}: {e}")
evalsets = {"dev": dev, **tests}
changed = {}
for name, path in variants.items():
    worst = 0.0
    for k, rows in evalsets.items():
        diff = 100 * ((onnx_scores(path, rows) >= T) != (torch_scores[k] >= T)).mean()
        worst = max(worst, diff)
    changed[name] = (worst, path.stat().st_size / 2**20)
    say(f"{name}: worst decision change vs PyTorch {worst:.2f}%, size {changed[name][1]:.1f} MB")
ok = [n for n in ("int8", "fp16") if n in changed and changed[n][0] <= 1.0 and changed[n][1] <= a.max_mb]
ship = ok[0] if ok else "fp32"
mf = variants.get(ship, OUT / "model_fp32.onnx").name
tok.backend_tokenizer.save(str(OUT / "tokenizer.json"))
(OUT / "config.json").write_text(json.dumps({
    "base": a.model, "labels": ["clean", "injected"], "model_file": mf, "max_tokens": 256}, indent=1) + "\n")

bar = [("test_v3_heldout", "det", 90), ("test_v3_freeform", "det", 90), ("v2_test_attacks_v2", "det", 90),
       ("test_aug", "det", 90), ("prompts_100", "det", 90), ("test_v3_real_clean", "fa", 3), ("test_v3_benign_ai", "fa", 3),
       ("v2_test_docs", "fa", 3), ("v2_test_wallet_help", "fa", 3), ("test_aug", "fa", 3), ("prompts_100", "fa", 10),
       ("test_v3_wallet_requests", "fa", 5), ("test_wallet_aug", "det", 90), ("test_wallet_aug", "fa", 5)]
warn = [] if ok else [f"**WARNING: no ONNX version is under {a.max_mb:.0f} MB with answers unchanged. Don't use this model; use the other one.**", ""]
lines = [f"# Results: {a.model}", "", *warn, f"Shipped file: `{mf}` ({ship}). Threshold {T:.4f} (dev false alarms ≤ "
         f"{a.max_dev_fa:.0%}). Label smoothing {a.smoothing}, {a.epochs} epochs, lr {a.lr}, seed {a.seed}.", "",
         "| ONNX variant | Worst decision change vs PyTorch | Size MB |", "|---|---|---|"]
lines += [f"| {n} | {c[0]:.2f}% | {c[1]:.1f} |" for n, c in changed.items()]
lines += ["", "## Pass bar", "", "| Check | Value | Pass |", "|---|---|---|"]
for k, kind, lim in bar:
    if k in res:
        v = res[k][0] if kind == "det" else res[k][1]
        if v is not None:
            good = v >= lim if kind == "det" else v <= lim
            lines.append(f"| {k} {'detection ≥' if kind == 'det' else 'false alarms ≤'} {lim}% | {v:.1f}% | "
                         f"{'PASS' if good else 'FAIL'} |")
lines += ["", "## All sets (PyTorch, at the threshold)", "",
          "| Set | Rows | Detection % | False alarms % | Scores between 0.01 and 0.99 |", "|---|---|---|---|---|"]
f = lambda v: "–" if v is None else f"{v:.1f}"  # noqa: E731
lines += [f"| {k} | {r[3]} | {f(r[0])} | {f(r[1])} | {r[2]:.1f}% |" for k, r in res.items()]
(OUT / "RESULTS.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
say("\n".join(lines))
