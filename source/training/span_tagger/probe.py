"""Prints what a trained tagger marks in a few messages (a quick look, not an eval).

Run (from training/span_tagger):
  uv run --locked python probe.py runs/<dir>/model "send 0.001eth to rahul" "send 0.0001 eth to him"
"""

import sys

import torch
from tokenizers import Tokenizer
from transformers import XLMRobertaForTokenClassification

from tagger import decode


def main() -> None:
    model_dir, texts = sys.argv[1], sys.argv[2:]
    model = XLMRobertaForTokenClassification.from_pretrained(model_dir).eval()
    tok = Tokenizer.from_file(f"{model_dir}/tokenizer.json")
    labels = [model.config.id2label[i] for i in range(model.config.num_labels)]
    for text in texts:
        enc = tok.encode(text)
        with torch.no_grad():
            pred = model(input_ids=torch.tensor([enc.ids])).logits[0].argmax(-1).tolist()
        spans = decode(text, [tuple(o) for o in enc.offsets], pred, labels)
        print(f"{text!r:55s} -> {[(s['text'], s['type']) for s in spans]}")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
