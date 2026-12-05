"""Runs a trained tagger over eval cases and saves its raw spans (no code rules after it), for
run_eval.py --spans-from.

Run (from training/span_tagger, in its own environment):
  uv run --locked python predict.py --model runs/<dir>/model \
      --cases ../../../tests/information_extraction/privacy/held/dev_cases.jsonl --label tagger-b1-dev
then score it (from the repository root):
  python ../tests/information_extraction/privacy/run_eval.py --label <name> --spans-from tagger-b1-dev --cases <same cases>

Writes runs/eval/<YYYYmmdd-HHMMSS>_<label>/ (git.txt, command.txt, predictions.jsonl appended per case) and
../tests/information_extraction/privacy/results/<label>.json in the shape run_eval.py reads.

--model can also be a 4-bit ONNX file from quantize.py (runs/<dir>/onnx/model_q4.onnx), run with ONNX Runtime.
"""

import argparse
import hashlib
import json
import os
import statistics
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
import torch
from tokenizers import Tokenizer
from transformers import XLMRobertaForTokenClassification

from tagger import decode

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]


def sh(*cmd: str) -> str:
    return subprocess.run(cmd, capture_output=True, text=True, cwd=HERE, check=False).stdout.strip()


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--cases", required=True)
    ap.add_argument("--label", required=True)
    ap.add_argument("--threads", type=int, default=1, help="CPU threads (latency is measured on the CPU)")
    ap.add_argument("--o-bias", type=float, default=0.0, help="added to the 'O' (not private) logit of every token")
    args = ap.parse_args()
    torch.set_num_threads(args.threads)
    run = HERE / "runs" / "eval" / f"{time.strftime('%Y%m%d-%H%M%S')}_{args.label}"
    run.mkdir(parents=True)
    (run / "git.txt").write_text(f"commit {sh('git', 'rev-parse', 'HEAD')}\nbranch {sh('git', 'branch', '--show-current')}\n"
                                 f"status:\n{sh('git', 'status', '--porcelain')}\n", encoding="utf-8")
    (run / "command.txt").write_text(f"{' '.join(sys.argv)}\ncwd {os.getcwd()}\n", encoding="utf-8")

    model_path = Path(args.model)
    if model_path.suffix == ".onnx":  # quantize.py's layout: <run>/onnx/model_q4.onnx next to <run>/config.json
        import onnxruntime as ort

        model_dir, weights = model_path.parents[1], model_path
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = args.threads
        sess = ort.InferenceSession(str(model_path), opts, providers=["CPUExecutionProvider"])
        id2label = json.loads((model_dir / "config.json").read_text(encoding="utf-8"))["id2label"]
        label_list = [id2label[str(i)] for i in range(len(id2label))]

        def logits_of(ids: list[int]) -> torch.Tensor:
            x = np.array([ids], dtype=np.int64)
            return torch.from_numpy(sess.run(["logits"], {"input_ids": x, "attention_mask": np.ones_like(x)})[0][0])
    else:
        model_dir, weights = model_path, model_path / "model.safetensors"
        model = XLMRobertaForTokenClassification.from_pretrained(model_dir).eval()
        label_list = [model.config.id2label[i] for i in range(model.config.num_labels)]

        def logits_of(ids: list[int]) -> torch.Tensor:
            return model(input_ids=torch.tensor([ids])).logits[0]
    tok = Tokenizer.from_file(str(model_dir / "tokenizer.json"))
    o_index = label_list.index("O")
    cases_path = Path(args.cases)
    cases = [json.loads(l) for l in cases_path.read_text(encoding="utf-8").splitlines() if l.strip()]

    def read(text: str) -> list[dict]:
        enc = tok.encode(text)
        ids, offsets = enc.ids[:256], [tuple(o) for o in enc.offsets[:256]]
        with torch.no_grad():
            logits = logits_of(ids)
            logits[:, o_index] += args.o_bias  # sensitivity: a higher bias masks only what the model is surer of
            pred = logits.argmax(-1).tolist()
        return decode(text, offsets, pred, label_list)

    read("warm up")
    rows, lat = [], []
    with open(run / "predictions.jsonl", "a", encoding="utf-8") as out:
        for c in cases:
            started = time.perf_counter()
            spans = read(c["text"])
            lat.append(time.perf_counter() - started)
            row = {"id": c["id"], "text": c["text"], "modelSpans": spans}
            out.write(json.dumps(row, ensure_ascii=False) + "\n")
            out.flush()
            rows.append(row)
    summary = {"latency_s": {"median": round(statistics.median(lat), 3), "p90": round(sorted(lat)[int(0.9 * len(lat)) - 1], 3),
                             "max": round(max(lat), 3)}}
    prov = {"model": str(model_path.resolve()), "model_sha256": hashlib.sha256(weights.read_bytes()).hexdigest(),
            "cases": str(cases_path), "cases_sha256": hashlib.sha256(cases_path.read_bytes()).hexdigest(),
            "commit": sh("git", "rev-parse", "HEAD"), "run_dir": str(run), "threads": args.threads, "o_bias": args.o_bias}
    result = {"label": args.label, "provenance": prov, "summary": summary, "rows": rows}
    (ROOT.parent / "tests" / "information_extraction" / "privacy" / "results" / f"{args.label}.json").write_text(json.dumps(result, indent=1, ensure_ascii=False), encoding="utf-8")
    print(json.dumps({"label": args.label, "cases": len(rows), **summary}))


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
