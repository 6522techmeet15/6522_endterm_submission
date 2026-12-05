"""The local span tagger: a token tagger fine-tuned from newmean-ai/pii-large (model.py) that finds
the people, reasons, amounts, clock times and contact and bank details in a message. Call
model.read_spans(text). It replaced the query_decomposer (a local LLM) on 2026-11-21 and GLiNER on 2026-11-24."""
