# Documents

[docs](../../README.md) > [features](../README.md) > documents

Attach a PDF or picture, or type a link, then ask about it: "what does this invoice say?", "pay this".

| | Paying from a document |
|---|---|
| **Model proposes** | `read_document` to read it, then `propose_transfer` with the payee and amount as the document writes them. With several payees, it lists them and asks which. When you attach a document, the page also shows Pay buttons for the rows code read, or says which rows it could not offer |
| **You approve** | a card that asks you to tick each value from the document, naming it. For "pay every line", one confirmation after checking every row |
| **Wallet signs** | the transfer, or one bundle for several lines |
| **Leaves the computer** | for a typed link, a fetch of that page (through the proxy when set), and optionally a Safe Browsing lookup. Files never leave the computer |

## What happens to the file

The document reader opens it in the strongest isolation available (on Windows, and on macOS without Docker, a plain subprocess, which is not a sandbox: see [isolation](../../attack-resistance/malicious-content/documents/README.md#isolation)) and keeps only what a person can see. Hidden text, instructions aimed at the AI, scam links and Unicode tricks get a FLAG (you choose whether to continue) or a REJECT (nothing is kept). Code, not a model, finds the payment values. Details: [malicious content](../../attack-resistance/malicious-content/README.md).

Only the visible text and the verdict are stored, in `general.db`, until the chat is deleted. The file itself is not kept. The page never sees the text, only the verdict, the payment values and small cut-outs of where they appear.

## Limits

Up to 10 MB and 20 pages per file. PDFs, JPEG and PNG pictures, and web pages (pages that need JavaScript are printed to PDF by your installed browser first). PDF links are refused. 10 documents a minute.

## Effect on automatic payments

Once a chat has read a document, a web page or pasted text, automatic payments are off for that chat.

Back to [features](../README.md).
