"""Exports a trained tagger to ONNX and quantizes it in the layout newmean-ai/pii-large ships (see rebuild.py):
every weight MatMul as MatMulNBits (--bits, blocks of --block-size, symmetric or with zero points), the
embedding tables as uint8 with one scale and zero point per table, biases and LayerNorms in float.

Upstream's own setting (4 bits, blocks of 32, symmetric) changes about a third of a fine-tuned tagger's
tags: fine-tuning moves the weights off the grid upstream was trained for. 4 bits in blocks of 16 with
zero points, or 8 bits, stay close (see run 20261124-000809_b123-aug05-q4).

Run (from training/span_tagger):
  uv run --locked python quantize.py --model runs/<dir>/model --name <name> --bits 4 --block-size 16 \
      --asymmetric --check-cases ../../../tests/information_extraction/privacy/held/dev_cases.jsonl

Writes runs/<YYYYmmdd-HHMMSS>_<name>/ with git.txt, command.txt, model_fp32.onnx (the export, kept for
checking), onnx/model_q<bits>.onnx (debug metadata stripped: no local paths), config.json and tokenizer.json (the upstream layout), and check.json:
how far the export and the quantized model are from the PyTorch model on the check texts (max logit
difference, tokens whose tag changes, at o_bias 0 and 2.5). Stops if the float export does not match.
"""

import argparse
import hashlib
import json
import shutil
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
import torch
from onnx import helper, numpy_helper
from onnxruntime.quantization.matmul_nbits_quantizer import MatMulNBitsQuantizer
from tokenizers import Tokenizer
from transformers import XLMRobertaForTokenClassification

HERE = Path(__file__).resolve().parent
EXPORT_MAX_DIFF = 1e-3
BIASES = (0.0, 2.5)


def sh(*cmd: str) -> str:
    return subprocess.run(cmd, capture_output=True, text=True, cwd=HERE, check=False).stdout.strip()


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def export(model: XLMRobertaForTokenClassification, path: Path) -> None:
    ids = torch.tensor([[0, 1000, 2000, 3000, 2]])
    batch, seq = torch.export.Dim("batch"), torch.export.Dim("seq")
    torch.onnx.export(model, (ids, torch.ones_like(ids)), str(path), input_names=["input_ids", "attention_mask"],
                      output_names=["logits"], dynamic_shapes=({0: batch, 1: seq}, {0: batch, 1: seq}), dynamo=True,
                      external_data=False)


def quantize_embeddings(model: onnx.ModelProto) -> list[str]:
    """Each float table read by a Gather becomes uint8 + DequantizeLinear (one scale and zero point per table)."""
    inits = {i.name: i for i in model.graph.initializer}
    done, new_nodes = [], []
    for node in model.graph.node:
        name = node.input[0] if node.op_type == "Gather" else None
        if name not in inits or name in done or inits[name].data_type != onnx.TensorProto.FLOAT:
            continue
        w = numpy_helper.to_array(inits[name])
        lo, hi = min(float(w.min()), 0.0), max(float(w.max()), 0.0)
        scale = (hi - lo) / 255.0
        zp = int(round(-lo / scale))
        q = np.clip(np.round(w / scale) + zp, 0, 255).astype(np.uint8)
        model.graph.initializer.remove(inits[name])
        model.graph.initializer.extend([numpy_helper.from_array(q, f"{name}_quantized"),
                                        numpy_helper.from_array(np.array(scale, dtype=np.float32), f"{name}_scale"),
                                        numpy_helper.from_array(np.array(zp, dtype=np.uint8), f"{name}_zero_point")])
        new_nodes.append(helper.make_node("DequantizeLinear", [f"{name}_quantized", f"{name}_scale", f"{name}_zero_point"],
                                          [name], name=f"{name}_dequant"))
        done.append(name)
    for i, n in enumerate(new_nodes):
        model.graph.node.insert(i, n)
    return done


def strip_metadata(model: onnx.ModelProto) -> int:
    """Removes the exporter's debug metadata (Python stack traces with this machine's paths, FX node names,
    scopes) and doc strings: ONNX Runtime never reads them, and the shipped file must not carry local paths.
    Returns how many entries were removed."""
    graph = model.graph
    removed = len(model.metadata_props) + len(graph.metadata_props)
    del model.metadata_props[:], graph.metadata_props[:]
    model.doc_string = graph.doc_string = ""
    for item in [*graph.node, *graph.initializer, *graph.input, *graph.output, *graph.value_info]:
        removed += len(item.metadata_props)
        del item.metadata_props[:]
        item.doc_string = ""
    return removed


def compare(texts: list[str], tok: Tokenizer, ref_model, sess: ort.InferenceSession, o_index: int) -> dict:
    worst, tokens = 0.0, 0
    changed = {b: 0 for b in BIASES}
    texts_changed = {b: 0 for b in BIASES}
    for text in texts:
        ids = np.array([tok.encode(text).ids[:256]], dtype=np.int64)
        mask = np.ones_like(ids)
        with torch.no_grad():
            ref = ref_model(input_ids=torch.from_numpy(ids), attention_mask=torch.from_numpy(mask)).logits[0].numpy()
        got = sess.run(["logits"], {"input_ids": ids, "attention_mask": mask})[0][0]
        worst = max(worst, float(np.abs(ref - got).max()))
        tokens += len(ref)
        for b in BIASES:
            r, g = ref.copy(), got.copy()
            r[:, o_index] += b
            g[:, o_index] += b
            diff = int((r.argmax(-1) != g.argmax(-1)).sum())
            changed[b] += diff
            texts_changed[b] += diff > 0
    return {"texts": len(texts), "tokens": tokens, "max_abs_logit_diff": worst,
            "tokens_changed": {str(b): changed[b] for b in BIASES}, "texts_changed": {str(b): texts_changed[b] for b in BIASES}}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True, help="runs/<dir>/model (config.json, model.safetensors, tokenizer.json)")
    ap.add_argument("--name", required=True)
    ap.add_argument("--check-cases", required=True, help="jsonl with a 'text' per line; only the texts are read")
    ap.add_argument("--bits", type=int, required=True, choices=(4, 8))
    ap.add_argument("--block-size", type=int, required=True)
    ap.add_argument("--asymmetric", action="store_true", help="a zero point per block (default: symmetric)")
    ap.add_argument("--accuracy-level", type=int, choices=(0, 1, 2, 3, 4), default=0,
                    help="MatMulNBits compute type: 0 dequantizes to float (slow for 8 bits), 4 computes in int8")
    args = ap.parse_args()

    run = HERE / "runs" / f"{time.strftime('%Y%m%d-%H%M%S')}_{args.name}"
    run.mkdir(parents=True)
    (run / "git.txt").write_text(f"commit {sh('git', 'rev-parse', 'HEAD')}\nbranch {sh('git', 'branch', '--show-current')}\n"
                                 f"status:\n{sh('git', 'status', '--porcelain')}\n", encoding="utf-8")
    (run / "command.txt").write_text(f"{' '.join(sys.argv)}\ncwd {Path.cwd()}\n", encoding="utf-8")
    log = open(run / "quantize.log", "a", encoding="utf-8")

    def say(msg: str) -> None:
        print(msg, flush=True)
        log.write(msg + "\n")
        log.flush()

    model_dir = Path(args.model)
    torch.manual_seed(0)
    model = XLMRobertaForTokenClassification.from_pretrained(model_dir).eval()
    tok = Tokenizer.from_file(str(model_dir / "tokenizer.json"))
    labels = [model.config.id2label[i] for i in range(model.config.num_labels)]
    o_index = labels.index("O")
    check_path = Path(args.check_cases)
    texts = [json.loads(l)["text"] for l in check_path.read_text(encoding="utf-8").splitlines() if l.strip()]
    say(f"model {model_dir.resolve()} sha256 {sha256(model_dir / 'model.safetensors')}")
    say(f"check texts {check_path} ({len(texts)}) sha256 {sha256(check_path)}")

    fp32 = run / "model_fp32.onnx"
    export(model, fp32)
    fp32_check = compare(texts, tok, model, ort.InferenceSession(str(fp32), providers=["CPUExecutionProvider"]), o_index)
    say(f"fp32 export vs torch: {json.dumps(fp32_check)}")
    if fp32_check["max_abs_logit_diff"] > EXPORT_MAX_DIFF or any(fp32_check["tokens_changed"].values()):
        sys.exit("the float export does not match the PyTorch model; not quantizing")

    q = MatMulNBitsQuantizer(onnx.load(str(fp32)), bits=args.bits, block_size=args.block_size,
                             is_symmetric=not args.asymmetric, accuracy_level=args.accuracy_level or None)
    q.process()
    qmodel = q.model.model
    tables = quantize_embeddings(qmodel)
    say(f"stripped {strip_metadata(qmodel)} debug metadata entries")
    ops = {}
    for n in qmodel.graph.node:
        ops[n.op_type] = ops.get(n.op_type, 0) + 1
    say(f"MatMulNBits {ops.get('MatMulNBits', 0)}, float MatMul left {ops.get('MatMul', 0)}, uint8 tables {tables}")
    (run / "onnx").mkdir()
    q4 = run / "onnx" / f"model_q{args.bits}.onnx"
    onnx.save(qmodel, str(q4))
    for name in ("config.json", "tokenizer.json"):
        shutil.copy(model_dir / name, run / name)

    q4_check = compare(texts, tok, model, ort.InferenceSession(str(q4), providers=["CPUExecutionProvider"]), o_index)
    say(f"quantized vs torch: {json.dumps(q4_check)}")
    result = {"bits": args.bits, "block_size": args.block_size, "symmetric": not args.asymmetric,
              "accuracy_level": args.accuracy_level, "source_model": str(model_dir.resolve()), "source_sha256": sha256(model_dir / "model.safetensors"),
              "check_cases": str(check_path), "check_sha256": sha256(check_path), "fp32_export": fp32_check,
              "q4": q4_check, "q4_sha256": sha256(q4), "q4_bytes": q4.stat().st_size,
              "source_bytes": (model_dir / "model.safetensors").stat().st_size, "ops": ops, "uint8_tables": tables}
    (run / "check.json").write_text(json.dumps(result, indent=1), encoding="utf-8")
    say(f"wrote {q4} ({q4.stat().st_size / 1e6:.1f} MB, from {result['source_bytes'] / 1e6:.1f} MB)")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
