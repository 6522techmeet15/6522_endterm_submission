"""Rebuilds newmean-ai/pii-large as a PyTorch XLMRobertaForTokenClassification from its 4-bit ONNX file.

The release has no float checkpoint. The ONNX graph keeps the layer weights as MatMulNBits (4 bits,
blocks of 32, one scale per block, default zero point 8) and the embeddings as uint8 with one
scale and zero point per table; everything else (biases, LayerNorms) is float. Dequantizing them gives
the weights the ONNX model actually computes with, so the rebuilt model should match ONNX Runtime's
logits up to float rounding. This script checks that on a few texts and refuses to save otherwise.

Run (from training/span_tagger):
  uv run --locked python rebuild.py data/base/pii-large data/base/pii-large-torch
"""

import json
import re
import sys
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
import torch
from onnx import helper, numpy_helper
from tokenizers import Tokenizer
from transformers import XLMRobertaConfig, XLMRobertaForTokenClassification

CHECK_TEXTS = [
    "send 0.5 eth to Rahul bhaiya for the cab, his upi is rahul.k@okaxis",
    "My email is kim@example.com and my phone is +91 98450 12345",
    "Dr. Bhatt ko ₹500 bhej do, kal ka dinner",
    "what's my balance?",
]
MAX_ABS_DIFF = 1e-3


def dequant_nbits(q: np.ndarray, scales: np.ndarray, k: int) -> np.ndarray:
    """MatMulNBits B [N, blocks, 16] uint8 (two 4-bit values per byte, low nibble first) -> W [N, K]."""
    low, high = q & 0x0F, q >> 4
    vals = np.stack([low, high], axis=-1).reshape(q.shape[0], q.shape[1], -1).astype(np.float32)  # [N, blocks, 32]
    w = (vals - 8.0) * scales[:, :, None]
    return w.reshape(q.shape[0], -1)[:, :k]


def onnx_weights(path: Path) -> tuple[dict[str, np.ndarray], int]:
    graph = onnx.load(str(path)).graph
    inits = {i.name: numpy_helper.to_array(i) for i in graph.initializer}
    state: dict[str, np.ndarray] = {}
    for name, arr in inits.items():
        if name.startswith("m.") and not re.search(r"_(quantized|scale|zero_point)$", name):
            state[name[2:]] = arr.astype(np.float32)
    for table in ("word_embeddings", "position_embeddings", "token_type_embeddings"):
        base = f"m.roberta.embeddings.{table}.weight"
        q = inits[f"{base}_quantized"].astype(np.float32)
        state[f"roberta.embeddings.{table}.weight"] = (q - float(inits[f"{base}_zero_point"])) * float(inits[f"{base}_scale"])
    for node in graph.node:
        if node.op_type != "MatMulNBits":
            continue
        attrs = {a.name: helper.get_attribute_value(a) for a in node.attribute}
        assert attrs["bits"] == 4 and attrs["block_size"] == 32 and len(node.input) == 3, attrs
        w = dequant_nbits(inits[node.input[1]], inits[node.input[2]], attrs["K"])
        out = node.output[0]
        if out == "logits" or "classifier" in out:
            key = "classifier.weight"
        else:
            m = re.match(r"/m/roberta/encoder/(layer\.\d+)/(.+)/MatMul_output_0$", out)
            assert m, out
            key = f"roberta.encoder.{m.group(1)}.{m.group(2).replace('/', '.')}.weight"
        state[key] = w
    num_labels = inits["m.classifier.bias"].shape[0]
    return state, num_labels


def main() -> None:
    src, dst = Path(sys.argv[1]), Path(sys.argv[2])
    onnx_path = src / "onnx" / "model_q4.onnx"
    meta = json.loads((src / "config.json").read_text(encoding="utf-8"))
    state, num_labels = onnx_weights(onnx_path)
    vocab, hidden = state["roberta.embeddings.word_embeddings.weight"].shape
    config = XLMRobertaConfig(
        vocab_size=vocab, hidden_size=hidden, num_hidden_layers=meta["architecture"]["layers"],
        num_attention_heads=hidden // 32, intermediate_size=state["roberta.encoder.layer.0.intermediate.dense.weight"].shape[0],
        max_position_embeddings=state["roberta.embeddings.position_embeddings.weight"].shape[0], type_vocab_size=1,
        layer_norm_eps=1e-5, pad_token_id=1, bos_token_id=0, eos_token_id=2, num_labels=num_labels,
        id2label={int(k): v for k, v in meta["id2label"].items()}, label2id={v: int(k) for k, v in meta["id2label"].items()},
    )
    model = XLMRobertaForTokenClassification(config).eval()
    expected = set(model.state_dict())
    loaded = {k: torch.from_numpy(np.ascontiguousarray(v)) for k, v in state.items() if k in expected}
    missing = expected - set(loaded) - {"roberta.embeddings.position_ids", "roberta.embeddings.token_type_ids"}
    unused = set(state) - expected
    if missing or unused:
        sys.exit(f"weights do not line up: missing {sorted(missing)}, unused {sorted(unused)}")
    model.load_state_dict(loaded, strict=False)

    tok = Tokenizer.from_file(str(src / "tokenizer.json"))
    sess = ort.InferenceSession(str(onnx_path), providers=["CPUExecutionProvider"])
    worst = 0.0
    for text in CHECK_TEXTS:
        ids = np.array([tok.encode(text).ids], dtype=np.int64)
        mask = np.ones_like(ids)
        ref = sess.run(["logits"], {"input_ids": ids, "attention_mask": mask})[0]
        with torch.no_grad():
            got = model(input_ids=torch.from_numpy(ids), attention_mask=torch.from_numpy(mask)).logits.numpy()
        diff = float(np.abs(ref - got).max())
        same = bool((ref.argmax(-1) == got.argmax(-1)).all())
        print(f"max |diff| {diff:.2e}  same labels {same}  | {text}")
        worst = max(worst, diff)
        if not same:
            sys.exit("labels differ from ONNX Runtime; not saving")
    if worst > MAX_ABS_DIFF:
        sys.exit(f"logits differ by {worst:.2e} > {MAX_ABS_DIFF}; not saving")
    dst.mkdir(parents=True, exist_ok=False)
    model.save_pretrained(dst)
    for name in ("tokenizer.json", "tokenizer_config.json", "LICENSE", "NOTICE", "REVISION"):
        (dst / name).write_bytes((src / name).read_bytes())
    print(f"saved {dst} ({sum(p.numel() for p in model.parameters()) / 1e6:.1f}M parameters, worst diff {worst:.2e})")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
