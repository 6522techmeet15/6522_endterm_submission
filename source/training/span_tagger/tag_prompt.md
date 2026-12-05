# Tagging existing wallet-chat messages

This measures you as a span reader: you tag messages someone else wrote, so we can compare you with the
local model on the same eval.

1. Read `training/span_tagger/prompt.md` and use only its sections **Tags** and **Where each tag starts
   and ends**. Ignore the rest (there are no specs here, and you do not write new messages).
2. Read the cases file the task names: one JSON object per line, each with `id` and `text`. Ignore every
   other field.
3. For each case, copy `text` exactly, character for character, and wrap the private spans in tags. Do not
   fix typos, change spacing or punctuation, or add or remove anything except the tags. A message may have
   nothing private; then it stays unchanged.
4. Write the output file the task names, as UTF-8 JSON: `{"items": [{"id": "...", "tagged": "..."}]}`, one
   item per case in file order. Write all items in one go. Do not change any other file. When the file is
   written, reply with only the number of items.
