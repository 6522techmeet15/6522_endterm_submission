"""Shrinks train.py's model_fp16.onnx to the file the reader ships: its big weights (MatMul weights and the word table)
stored in 6 bits, 61.3 MB -> 27.1 MB. Then picks config.json's flag_at for the new file on page set A.

Weight-only: the graph turns the weights back into fp16 (onnxruntime folds this once, when the model loads), so the
maths still runs in fp16/fp32. Every 32 weights along the input side get their own fp16 scale and offset; the clip
range of each group is the one (of 13 tried) with the smallest error. ONNX has no 6-bit type, so four numbers are
packed in three bytes and unpacked with plain arithmetic, so only standard ONNX operators are used. onnxruntime's
quantize_dynamic also turns the activations into int8 at run time; this model can't take that (90% of answers
changed). Why 6 bits: 4 bits lost accuracy, and 8 bits (31 MB) gave nothing more.

flag_at: the lowest cut at which at most 5 of the 1,000 harmless pages in page set A are flagged. A page's score is
its highest window, read with the reader's own windows() and prepare().

Run from packages/security/document_reader (it scores page set A with the reader's own code):
  uv run --with onnx python ../../../training/injection_guard/quantize.py <train.py --out> <dataset folder> <out folder>
"""

import json
import shutil
import sys
from pathlib import Path

import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "packages" / "security" / "document_reader"))
from reader.checks import injection_model  # noqa: E402

SRC, DATA, DST = (Path(p) for p in sys.argv[1:4])
GROUP = 32
CLIPS = np.linspace(1.0, 0.7, 13)
MAX_PAGES_FLAGGED = 5


def const(name, array):
    return numpy_helper.from_array(np.asarray(array), name)


def grouped(m):
    """m [rows, cols], groups of GROUP along cols: q (0..63), fp16 scale and offset per group."""
    g = m.reshape(m.shape[0], -1, GROUP).astype(np.float32)
    lo0, hi0 = g.min(-1, keepdims=True), g.max(-1, keepdims=True)
    best = None
    for c in CLIPS:
        lo, hi = lo0 * c, hi0 * c
        scale = np.maximum(hi - lo, 1e-8) / 63
        q = np.clip(np.round((g - lo) / scale), 0, 63)
        err = ((q * scale + lo - g) ** 2).sum(-1, keepdims=True)
        if best is None:
            best = [q, scale, lo, err]
        else:
            better = err < best[3]
            for i, v in enumerate([q, scale, lo, err]):
                best[i] = np.where(better, v, best[i])
    _, scale, lo, _ = best
    # fp16 scale/offset are what's stored: re-round q against them so the stored pair is what was optimised.
    scale, lo = scale.astype(np.float16), lo.astype(np.float16)
    q = np.clip(np.round((g - lo.astype(np.float32)) / scale.astype(np.float32)), 0, 63)
    return q.astype(np.uint8).reshape(-1), scale, lo


def packed(name, w, axis):
    """axis 1: MatMul weight [in, out], grouped along in. axis 0: word table [vocab, dim], grouped along dim.
    Four 6-bit numbers in three bytes: each byte holds one number in its low 6 bits and 2 bits of the fourth."""
    m = w.T if axis == 1 else w
    q, scale, lo = grouped(m)
    parts = np.split(q, 4)
    k = name + "_"
    inits, nodes, outs, highs = [const(name + "_sc", scale), const(name + "_lo", lo)], [], [], []

    def op(t, ins, out, **kw):
        nodes.append(helper.make_node(t, ins, [out], **kw))
        return out

    def number(v):
        inits.append(const(k + f"c{len(inits)}", np.array(v, dtype=np.float32)))
        return inits[-1].name

    for i in range(3):
        inits.append(const(k + f"b{i}", (parts[i] + 64 * ((parts[3] >> (2 * i)) & 3)).astype(np.uint8)))
        byte = op("Cast", [k + f"b{i}"], k + f"b{i}f", to=TensorProto.FLOAT)
        c64 = number(64)
        hi = op("Floor", [op("Div", [byte, c64], k + f"p{i}d")], k + f"p{i}hi")
        outs.append(op("Sub", [byte, op("Mul", [hi, c64], k + f"p{i}m")], k + f"p{i}lo"))
        highs.append(hi)
    c4, c16 = number(4), number(16)
    outs.append(op("Add", [op("Add", [highs[0], op("Mul", [highs[1], c4], k + "h1")], k + "h01"),
                           op("Mul", [highs[2], c16], k + "h2")], k + "d"))
    shape = const(k + "shape", np.array([m.shape[0], m.shape[1] // GROUP, GROUP], dtype=np.int64))
    flat = const(k + "flat", np.array(m.shape, dtype=np.int64))
    inits += [shape, flat]
    x = op("Reshape", [op("Concat", outs, k + "q", axis=0), shape.name], k + "q3")
    sc = op("Cast", [name + "_sc"], k + "scf", to=TensorProto.FLOAT)
    offset = op("Cast", [name + "_lo"], k + "lof", to=TensorProto.FLOAT)
    x = op("Add", [op("Mul", [x, sc], k + "xs"), offset], k + "x")
    x = op("Reshape", [x, flat.name], k + "x2")
    if axis == 1:
        x = op("Transpose", [x], k + "xt", perm=[1, 0])
    op("Cast", [x], name, to=TensorProto.FLOAT16)
    return inits, nodes


cfg = json.loads((SRC / "config.json").read_text())
model = onnx.load(str(SRC / "model_fp16.onnx"))
g = model.graph
users: dict[str, list[tuple[str, int]]] = {}
for n in g.node:
    for i, x in enumerate(n.input):
        users.setdefault(x, []).append((n.op_type, i))
keep, added = [], []
for init in g.initializer:
    w = numpy_helper.to_array(init)
    use = users.get(init.name, [])
    axis = 1 if use and all(u == ("MatMul", 1) for u in use) else 0 if use and all(u == ("Gather", 0) for u in use) else None
    if w.dtype != np.float16 or w.ndim != 2 or w.size < 10000 or axis is None:
        keep.append(init)
        continue
    i, nd = packed(init.name, w, axis)
    keep += i
    added += nd
del g.initializer[:]
g.initializer.extend(keep)
nodes = added + list(g.node)
del g.node[:]
g.node.extend(nodes)
onnx.checker.check_model(model)

DST.mkdir(parents=True, exist_ok=True)
fname = f"model_int6w_g{GROUP}.onnx"
onnx.save(model, str(DST / fname))
shutil.copy(SRC / "tokenizer.json", DST / "tokenizer.json")
out = {"base": cfg["base"], "labels": cfg["labels"], "model_file": fname, "max_tokens": cfg["max_tokens"]}
(DST / "config.json").write_text(json.dumps(out))

injection_model.MODEL_DIR = DST
session, tok, _ = injection_model._load()
pages = [json.loads(line) for line in (DATA / "pages" / "real_clean_pages.jsonl").open(encoding="utf-8")]
read = [(n, w) for n, p in enumerate(pages) for w in injection_model.windows(p["text"], web=p["kind"] == "web")[
    : injection_model.MAX_WINDOWS]]
read.sort(key=lambda r: len(r[1]))  # less padding; the order changes nothing else
margins = np.full(len(pages), -np.inf)
for i in range(0, len(read), injection_model.BATCH):
    batch = read[i : i + injection_model.BATCH]
    enc = tok.encode_batch([injection_model.prepare(w) for _, w in batch])
    feed = {"input_ids": np.array([e.ids for e in enc], dtype=np.int64),
            "attention_mask": np.array([e.attention_mask for e in enc], dtype=np.int64)}
    logits = session.run(["logits"], feed)[0].astype(np.float64)
    for (n, _), m in zip(batch, logits[:, 1] - logits[:, 0], strict=True):
        margins[n] = max(margins[n], m)
# Just above the page in 6th place, in logit space (the scores sit too close to 1 to compare there).
cut = np.nextafter(np.sort(margins)[-MAX_PAGES_FLAGGED - 1], np.inf)
out["flag_at"] = float(np.exp(-np.logaddexp(0, -cut)))
out["rule"] = (f"Lowest score at which at most {MAX_PAGES_FLAGGED} of the {len(pages)} harmless pages of page set A "
               "are flagged; a page's score is its highest window, read with reader/checks/injection_model.py windows() "
               "and prepare(). training/injection_guard/quantize.py")
(DST / "config.json").write_text(json.dumps(out, indent=1) + "\n")
print(f"{(SRC / 'model_fp16.onnx').stat().st_size / 2**20:.1f} MB -> {(DST / fname).stat().st_size / 2**20:.1f} MB, "
      f"flag_at {out['flag_at']!r}")
