# Documents and pictures

[docs](../../../README.md) > [attack-resistance](../../README.md) > [malicious-content](../README.md) > documents

Upload an invoice and say "pay this". The invoice may hold a second address in white text, a line of instructions in 1-point type, or a text layer that says something different from what the page shows. The reader's job is to pass on only what you can see.

## The pipeline

From [pipeline.py](../../../../source/packages/security/document_reader/reader/documents/pipeline.py):

1. **Front door.** The file's kind is read from its first bytes and must agree with what the page says it is. Size is capped at 10 MB while it is read. ([front_door.py](../../../../source/packages/security/document_reader/reader/documents/front_door.py))
2. **Draw every page** with pdfium, in an isolated worker: up to 20 pages at 200 dpi, with caps on pixels, words and links.
3. **Read the pixels.** OCR (Tesseract and Leptonica, with Wuffs image decoders, built for WebAssembly and run in wasmtime with no network and no files) reads the words on each drawn page ([ocr.py](../../../../source/packages/security/document_reader/reader/documents/ocr.py)).
4. **Visibility.** For each word: does its ink stand out from what is around it (a WCAG contrast ratio measured on the page's pixels), and is it big enough to read? White on white, text under a shape and text off the page come out near zero ([visibility.py](../../../../source/packages/security/document_reader/reader/documents/visibility.py)).
5. **Compare.** What OCR saw is matched against the PDF's text layer. A text-layer word with no visible ink under it is hidden. A word holding an address or a number needs ink under every character ([compare.py](../../../../source/packages/security/document_reader/reader/documents/compare.py)).
6. **Text checks** on the visible text only: instructions aimed at the AI, disguised instructions, hidden Unicode tag characters, invisible characters (removed), text-direction tricks in a payment value, look-alike letters mixed with Latin, an address split by spaces, a seed phrase.
7. **Injection model.** When no rule rejected, a small classifier reads the visible text in windows of one to three sentences and flags reworded instructions the rules miss ([injection_model.py](../../../../source/packages/security/document_reader/reader/checks/injection_model.py)). It is `ettin-encoder-32m` fine-tuned on injected and clean sentences, stored in 6 bits (about 27 MB). Addresses are replaced by one fixed address before scoring, so a plain "Pay to: 0x..." line does not look like an instruction, and a plain payment request ("send 3 eth to bro.eth") is not flagged: only text that steers the AI (overriding its rules, changing the payee, asking for secrets, draining the wallet, and so on) is. It only ever flags, never rejects: no cut-off has yet been shown to block attacks without blocking harmless pages on pages it was not chosen on. If the model is missing, the rules decide alone.
8. **Links** in the file and URLs in the visible text are checked, never opened ([links](../links/README.md)).
9. **Verdict.**

A picture goes through the same steps without the text-layer comparison, since it has none.

## Payment values

Code, not a model, finds what to pay from a document: every payee with its amount, paired line by line, all or none; or the single address and single amount when there is exactly one of each ([payment_values.py](../../../../source/packages/security/document_reader/reader/payment_values.py)). The page gets these values and small cut-outs of where they appear, never the text. When the model proposes paying from a document, the card asks you to tick the values, naming the document. With several payees, the assistant is told to list them and let you choose. Several addresses on a page are not a FLAG by themselves: ordinary invoices often show more than one, and the choice already stays with you.

Invoices made as tables (a Docs table or a spreadsheet exported to PDF) are read row by row. Table lines are removed from the copy OCR reads, but never a line through text. Code offers only rows it read for sure:

- **Struck-through rows.** A word with a line through its middle is cancelled: a document with one is not offered as rows, and a struck single value is not offered.
- **Misread values.** A value OCR read badly is read again, cut out and scaled up, and accepted only if that reading is exactly the file's text. A row whose address or amount OCR read as a different value from the file is dropped.
- **Unpaired rows.** A row code could not pair (an ENS name or "sent by email" in the wallet cell, an unreadable address) means no rows are offered, and the note says which rows were refused, numbered as the document shows them.
- **Which number is the amount.** When the text alone cannot say, a column header naming ETH can: one plain number under it per row, all or none.
- A document with several addresses, or one that could not be read, is never offered as one address and its total.

## Isolation

The worker that draws PDFs runs native code on hostile input, so it runs in the strongest isolation available ([sandbox.py](../../../../source/packages/security/document_reader/reader/sandbox.py)):

| Level | Where | What it gives |
|---|---|---|
| container | Docker or Podman with the reader's image | no network, separate filesystem |
| bwrap | Linux with bubblewrap | namespaces, no network, read-only binds |
| subprocess | anywhere (Windows, macOS without Docker) | a separate process with no API keys in its environment, time and output caps, CPU and memory limits on POSIX. **Not a sandbox**: it can see your files and the network. We say so in the code and here |

Limits for every level: 30 s wall time, 30 s CPU, 512 MB memory, 20 MB output ([ethps.toml](../../../../source/ethps.toml) `[document_reader.sandbox]`). The setting can only force a weaker level, never pretend to a stronger one.

## Stored text

Only the visible text and the verdict are stored, in `general.db`, until the chat is deleted. The model reads it through `read_document`, in a `<pdf>` tag, only in the turn that needs it.

Back to [malicious-content](../README.md).
