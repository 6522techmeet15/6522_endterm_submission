"""Fine-tunes the rebuilt pii-large tagger on Haiku-written messages (see prompt.md).

Run (from training/span_tagger):
  uv run --locked python train.py --run-name b1 --data data/b1 --val-seeds 108
  uv run --locked python train.py --resume runs/<dir>          # continue a killed run

Each run writes runs/<YYYYmmdd-HHMMSS>_<name>/ with git.txt, command.txt, config.json, data.json,
dropped.jsonl, env.txt, gpu.txt, deps/, train.log, metrics.jsonl, val_predictions.jsonl, checkpoints/
and model/ (the final weights in Hugging Face format).
"""

import argparse
import hashlib
import json
import logging
import os
import platform
import random
import re
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
import torch
from tokenizers import Tokenizer
from transformers import XLMRobertaForTokenClassification, get_linear_schedule_with_warmup

from check_out import problems
from tagger import decode, labels, parse_tagged, token_targets

HERE = Path(__file__).resolve().parent
log = logging.getLogger("train")
STOP = False


def on_signal(signum, _frame) -> None:
    global STOP
    STOP = True
    log.warning("signal %s: finishing this step, then saving", signum)


def sh(*cmd: str) -> str:
    try:
        return subprocess.run(cmd, capture_output=True, text=True, cwd=HERE, check=False).stdout.strip()
    except OSError as e:
        return f"unavailable: {e}"


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def write_atomic(path: Path, obj) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    with open(tmp, "wb") as f:
        torch.save(obj, f)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def setup_run(args: argparse.Namespace) -> Path:
    if args.resume:
        run = Path(args.resume)
    else:
        run = HERE / "runs" / f"{time.strftime('%Y%m%d-%H%M%S')}_{args.run_name}"
        if args.run_name.startswith("debug_"):
            run = HERE / "runs" / "debug" / run.name
        run.mkdir(parents=True)
    handlers = [logging.FileHandler(run / "train.log", encoding="utf-8"), logging.StreamHandler(sys.stdout)]
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s", handlers=handlers, force=True)
    if not args.resume:
        status = sh("git", "status", "--porcelain")
        (run / "git.txt").write_text(f"commit {sh('git', 'rev-parse', 'HEAD')}\nbranch {sh('git', 'branch', '--show-current')}\n"
                                     f"remote {sh('git', 'remote', 'get-url', 'origin')}\nstatus:\n{status}\n", encoding="utf-8")
        if args.run_name.startswith("debug_"):
            (run / "git.diff").write_text(sh("git", "diff", "HEAD"), encoding="utf-8")
        (run / "command.txt").write_text(f"{' '.join(sys.argv)}\ncwd {os.getcwd()}\n"
                                         f"CUDA_VISIBLE_DEVICES={os.environ.get('CUDA_VISIBLE_DEVICES', '')}\n", encoding="utf-8")
        (run / "launch").mkdir()
        for f in ("train.py", "tagger.py", "check_out.py"):
            shutil.copy(HERE / f, run / "launch" / f)
        (run / "deps").mkdir()
        for f in ("pyproject.toml", "uv.lock"):
            shutil.copy(HERE / f, run / "deps" / f)
        (run / "deps" / "freeze.txt").write_text(sh("uv", "pip", "freeze"), encoding="utf-8")
        (run / "env.txt").write_text(f"python {platform.python_version()}\ntorch {torch.__version__}\ncuda {torch.version.cuda}\n"
                                     f"cudnn {torch.backends.cudnn.version()}\nos {platform.platform()}\n", encoding="utf-8")
        (run / "gpu.txt").write_text(sh("nvidia-smi"), encoding="utf-8")
        (run / "config.json").write_text(json.dumps(vars(args), indent=1), encoding="utf-8")
    return run


def load_rows(data_dirs: list[Path], run: Path, record: bool) -> tuple[list[dict], list[dict]]:
    """(rows, provenance) from every specs_<seed>.json / out_<seed>.json pair; failing rows go to dropped.jsonl
    (written once, when the run starts, not again on resume)."""
    rows, files = [], []
    dropped = open(run / "dropped.jsonl", "a" if record else "r", encoding="utf-8")
    for out_path in sorted(p for d in data_dirs for p in d.glob("out_*.json")):
        data_dir = out_path.parent
        seed = out_path.stem.split("_")[1]
        spec_path = data_dir / f"specs_{seed}.json"
        specs = {s["id"]: s for s in json.loads(spec_path.read_text(encoding="utf-8"))}
        items = json.loads(out_path.read_text(encoding="utf-8"))["items"]
        kept = 0
        for item in items:
            spec = specs.get(item["id"])
            why = ["id not in specs"] if spec is None else problems(spec, item["tagged"])
            if why:
                if record:
                    dropped.write(json.dumps({"id": item["id"], "reason": why, "tagged": item["tagged"]}, ensure_ascii=False) + "\n")
                continue
            text, spans = parse_tagged(item["tagged"], spec)
            rows.append({"id": item["id"], "seed": seed, "text": text, "spans": spans})
            kept += 1
        for p in (spec_path, out_path):
            files.append({"path": str(p), "resolved": str(p.resolve()), "sha256": sha256(p), "bytes": p.stat().st_size,
                          "mtime": p.stat().st_mtime})
        files[-1].update({"rows": len(items), "kept": kept})
        log.info("data %s: %d rows, kept %d, dropped %d", out_path.name, len(items), kept, len(items) - kept)
    dropped.close()
    return rows, files


def augment(rows: list[dict], p: float, seed: int) -> list[dict]:
    """Extra copies of a share p of the rows, each with one of: rAnDoM case, ALL CAPS, Title Case, lower case,
    or two neighbouring letters swapped in a word outside every span ("send" -> "sned"). Real users type like
    this, and capitals alone must not make a word a name. Every change keeps the text's length, so the spans
    still line up; a copy whose length would change (a few Unicode letters) is skipped."""
    rng = random.Random(f"augment-{seed}")
    out = []
    for r in rows:
        if rng.random() >= p:
            continue
        text, how = r["text"], rng.choice(["random", "random", "upper", "title", "lower", "typo", "typo"])
        if how == "random":
            new = "".join(c.upper() if rng.random() < 0.5 else c.lower() for c in text)
        elif how == "upper":
            new = text.upper()
        elif how == "title":
            new = text.title()
        elif how == "lower":
            new = text.lower()
        else:
            free = [m for m in re.finditer(r"[A-Za-z]{4,}", text)
                    if not any(m.start() < b and m.end() > a for a, b, _ in r["spans"])]
            if not free:
                continue
            m = rng.choice(free)
            i = rng.randrange(m.start() + 1, m.end() - 2)
            new = text[:i] + text[i + 1] + text[i] + text[i + 2:]
        if len(new) != len(text) or new == text:
            continue
        out.append({**r, "id": f"{r['id']}#{how}", "text": new})
    return out


def featurize(rows: list[dict], tok: Tokenizer, base: XLMRobertaForTokenClassification, label_list: list[str],
              device: str, max_len: int) -> list[dict]:
    """Token ids, offsets and target distributions; the base model's own predictions come from the frozen base."""
    feats = []
    base.eval()
    for r in rows:
        enc = tok.encode(r["text"])
        ids, offsets = enc.ids[:max_len], [tuple(o) for o in enc.offsets[:max_len]]
        with torch.no_grad():
            probs = base(input_ids=torch.tensor([ids], device=device)).logits[0].softmax(-1).float().cpu().numpy()
        feats.append({**r, "ids": ids, "offsets": offsets, "target": token_targets(offsets, r["spans"], probs, label_list)})
    return feats


def batches(feats: list[dict], size: int, shuffle_seed: int | None):
    order = list(range(len(feats)))
    if shuffle_seed is not None:
        random.Random(shuffle_seed).shuffle(order)
    for i in range(0, len(order), size):
        chunk = [feats[j] for j in order[i:i + size]]
        n = max(len(f["ids"]) for f in chunk)
        ids = torch.ones((len(chunk), n), dtype=torch.long)  # pad id 1
        mask = torch.zeros((len(chunk), n), dtype=torch.long)
        target = torch.zeros((len(chunk), n, chunk[0]["target"].shape[1]))
        for k, f in enumerate(chunk):
            ids[k, :len(f["ids"])] = torch.tensor(f["ids"])
            mask[k, :len(f["ids"])] = 1
            target[k, :len(f["ids"])] = torch.from_numpy(f["target"])
        yield ids, mask, target


def loss_fn(logits: torch.Tensor, target: torch.Tensor) -> torch.Tensor:
    """Cross-entropy against target distributions; rows that sum to 0 (padding, special tokens) are skipped."""
    weight = target.sum(-1)
    per_token = -(target * logits.log_softmax(-1)).sum(-1)
    return (per_token * weight).sum() / weight.sum().clamp(min=1)


def span_f1(model, feats: list[dict], label_list: list[str], device: str, out_path: Path, step: int) -> dict:
    """Exact-match span F1 per type on the validation rows; predictions are appended to out_path."""
    model.eval()
    tp, fp, fn = {}, {}, {}
    with open(out_path, "a", encoding="utf-8") as out, torch.no_grad():
        for f in feats:
            pred = model(input_ids=torch.tensor([f["ids"]], device=device)).logits[0].argmax(-1).tolist()
            got = {(s["start"], s["end"], s["type"]) for s in decode(f["text"], f["offsets"], pred, label_list)}
            want = {(a, b, {"PERSON": "person", "AMOUNT": "amount", "REASON": "reason"}.get(k, k.lower()))
                    for a, b, k in f["spans"]}
            for t in {x[2] for x in got | want}:
                tp[t] = tp.get(t, 0) + len({x for x in got & want if x[2] == t})
                fp[t] = fp.get(t, 0) + len({x for x in got - want if x[2] == t})
                fn[t] = fn.get(t, 0) + len({x for x in want - got if x[2] == t})
            out.write(json.dumps({"step": step, "id": f["id"], "text": f["text"], "pred": sorted(got), "gold": sorted(want)},
                                 ensure_ascii=False) + "\n")
    model.train()
    res = {}
    for t in sorted(tp):
        p = tp[t] / max(tp[t] + fp[t], 1)
        r = tp[t] / max(tp[t] + fn[t], 1)
        res[t] = {"p": round(p, 4), "r": round(r, 4), "f1": round(2 * p * r / max(p + r, 1e-9), 4), "n": tp[t] + fn[t]}
    return res


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--run-name", default="run")
    ap.add_argument("--data", default="data/b1", help="comma-separated data directories")
    ap.add_argument("--val-seeds", default="108", help="comma-separated spec seeds held out for validation")
    ap.add_argument("--base", default="data/base/pii-large-torch")
    ap.add_argument("--epochs", type=int, default=6)
    ap.add_argument("--lr", type=float, default=5e-5)
    ap.add_argument("--head-lr", type=float, default=2e-3, help="learning rate of the classifier head")
    ap.add_argument("--batch-size", type=int, default=32)
    ap.add_argument("--warmup", type=float, default=0.1)
    ap.add_argument("--max-len", type=int, default=128)
    ap.add_argument("--max-steps", type=int, default=0, help="stop after this many steps (smoke tests)")
    ap.add_argument("--save-every", type=int, default=50)
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--augment", type=float, default=0.0,
                    help="share of training rows that get an extra copy with case noise or a typo (see augment())")
    ap.add_argument("--resume", help="a run directory to continue")
    args = ap.parse_args()
    if args.resume:
        saved = json.loads((Path(args.resume) / "config.json").read_text(encoding="utf-8"))
        args = argparse.Namespace(**{**saved, "resume": args.resume, "max_steps": args.max_steps})
    signal.signal(signal.SIGINT, on_signal)
    signal.signal(signal.SIGTERM, on_signal)
    run = setup_run(args)
    device = "cuda" if torch.cuda.is_available() else "cpu"
    random.seed(args.seed)
    np.random.seed(args.seed)
    torch.manual_seed(args.seed)
    commit = sh("git", "rev-parse", "HEAD")
    log.info("run %s | commit %s | device %s %s | seed %d", run, commit, device,
             torch.cuda.get_device_name(0) if device == "cuda" else "", args.seed)

    base_dir = HERE / args.base
    tok = Tokenizer.from_file(str(base_dir / "tokenizer.json"))
    base = XLMRobertaForTokenClassification.from_pretrained(base_dir).to(device)
    label_list = labels(base.config.id2label)
    rows, files = load_rows([HERE / d for d in args.data.split(",")], run, record=not args.resume)
    base_info = {"path": str(base_dir), "weights_sha256": sha256(base_dir / "model.safetensors"),
                 "upstream": "newmean-ai/pii-large", "revision": (base_dir / "REVISION").read_text().strip()}
    val_seeds = set(args.val_seeds.split(","))
    extra = augment([r for r in rows if r["seed"] not in val_seeds], args.augment, args.seed)
    log.info("augmentation: %d copies of %d training rows (p=%.2f)", len(extra), len(rows), args.augment)
    rows += extra
    data_json = {"inputs": files, "base_model": base_info, "rows": len(rows), "augmented": len(extra),
                 "train": sum(r["seed"] not in val_seeds for r in rows), "val": sum(r["seed"] in val_seeds for r in rows)}
    if args.resume:
        old = json.loads((run / "data.json").read_text(encoding="utf-8"))
        if [f["sha256"] for f in old["inputs"]] != [f["sha256"] for f in files] or old["base_model"] != base_info:
            sys.exit("data or base model changed since this run started; not resuming")
    else:
        (run / "data.json").write_text(json.dumps(data_json, indent=1), encoding="utf-8")
    log.info("data: %d rows (%d train, %d val), base %s@%s sha %s", len(rows), data_json["train"], data_json["val"],
             base_info["upstream"], base_info["revision"][:7], base_info["weights_sha256"][:12])

    feats = featurize(rows, tok, base, label_list, device, args.max_len)
    del base
    train_f = [f for f in feats if f["seed"] not in val_seeds]
    val_f = [f for f in feats if f["seed"] in val_seeds]

    model = XLMRobertaForTokenClassification.from_pretrained(
        base_dir, num_labels=len(label_list), id2label=dict(enumerate(label_list)),
        label2id={l: i for i, l in enumerate(label_list)}, ignore_mismatched_sizes=True).to(device)
    src = XLMRobertaForTokenClassification.from_pretrained(base_dir)
    with torch.no_grad():  # keep the base head for its 27 tags; only the new rows start fresh
        model.classifier.weight[: src.config.num_labels] = src.classifier.weight.to(device)
        model.classifier.bias[: src.config.num_labels] = src.classifier.bias.to(device)
    del src
    steps_per_epoch = -(-len(train_f) // args.batch_size)
    total = args.epochs * steps_per_epoch
    # The head's new rows start from scratch: at the encoder's learning rate Adam moves them too little to
    # tell AMOUNT from REASON in a few hundred steps, so the head trains faster.
    head = list(model.classifier.parameters())
    body = [p for n, p in model.named_parameters() if not n.startswith("classifier.")]
    opt = torch.optim.AdamW([{"params": body, "lr": args.lr}, {"params": head, "lr": args.head_lr}], weight_decay=0.01)
    sched = get_linear_schedule_with_warmup(opt, int(args.warmup * total), total)
    step, epoch, skip, best = 0, 0, 0, -1.0
    ckpt = run / "checkpoints" / "last.pt"
    ckpt.parent.mkdir(exist_ok=True)
    if args.resume and ckpt.exists():
        state = torch.load(ckpt, map_location=device, weights_only=False)
        model.load_state_dict(state["model"])
        opt.load_state_dict(state["opt"])
        sched.load_state_dict(state["sched"])
        step, epoch, skip, best = state["step"], state["epoch"], state["batch_in_epoch"], state["best"]
        random.setstate(state["rng_py"])
        np.random.set_state(state["rng_np"])
        torch.set_rng_state(state["rng_torch"].cpu())  # map_location moved it to the GPU
        if device == "cuda":
            torch.cuda.set_rng_state_all([s.cpu() for s in state["rng_cuda"]])
        log.info("resumed at step %d (epoch %d, batch %d)", step, epoch, skip)

    def save(batch_in_epoch: int) -> None:
        write_atomic(ckpt, {"model": model.state_dict(), "opt": opt.state_dict(), "sched": sched.state_dict(),
                            "step": step, "epoch": epoch, "batch_in_epoch": batch_in_epoch, "best": best,
                            "rng_py": random.getstate(), "rng_np": np.random.get_state(), "rng_torch": torch.get_rng_state(),
                            "rng_cuda": torch.cuda.get_rng_state_all() if device == "cuda" else None})
        log.info("saved checkpoint at step %d", step)

    metrics = open(run / "metrics.jsonl", "a", encoding="utf-8")
    model.train()
    started = time.time()
    while epoch < args.epochs and not STOP:
        for b, (ids, mask, target) in enumerate(batches(train_f, args.batch_size, args.seed + epoch)):
            if b < skip:
                continue
            ids, mask, target = ids.to(device), mask.to(device), target.to(device)
            loss = loss_fn(model(input_ids=ids, attention_mask=mask).logits, target)
            if not torch.isfinite(loss):
                save(b)
                sys.exit(f"non-finite loss at step {step}; stopped")
            opt.zero_grad()
            loss.backward()
            gnorm = float(torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0))
            opt.step()
            sched.step()
            step += 1
            if step % 10 == 0:
                rec = {"step": step, "epoch": epoch, "loss": round(loss.item(), 5), "lr": sched.get_last_lr()[0],
                       "grad_norm": round(gnorm, 4), "elapsed_s": round(time.time() - started, 1),
                       "gpu_mem_mb": round(torch.cuda.max_memory_allocated() / 2**20) if device == "cuda" else 0}
                metrics.write(json.dumps(rec) + "\n")
                metrics.flush()
                log.info("step %d loss %.4f lr %.2e gnorm %.3f", step, rec["loss"], rec["lr"], gnorm)
            if step % args.save_every == 0 or STOP:
                save(b + 1)
            if STOP or (args.max_steps and step >= args.max_steps):
                break
        else:
            skip = 0
            epoch += 1
            res = span_f1(model, val_f, label_list, device, run / "val_predictions.jsonl", step)
            metrics.write(json.dumps({"step": step, "epoch": epoch, "val": res}) + "\n")
            metrics.flush()
            log.info("epoch %d val %s", epoch, json.dumps(res))
            save(0)
            continue
        break
    if not STOP:
        model.save_pretrained(run / "model")
        (run / "model" / "tokenizer.json").write_bytes((base_dir / "tokenizer.json").read_bytes())
        log.info("done: %d steps in %.0fs, model in %s", step, time.time() - started, run / "model")


if __name__ == "__main__":
    main()
