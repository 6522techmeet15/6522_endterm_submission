# Malicious content

[docs](../../README.md) > [attack-resistance](../README.md) > malicious-content

The problem statement asks that the system use information from websites, documents and tool responses without letting hidden instructions redirect actions, extract information or grant permissions. ETHPS's answer has two parts:

1. **The document reader** opens every file and link in a sandbox and passes on **only what a person can see**. Text hidden in a PDF's text layer, white-on-white, off the page, too small to read, inside a `display:none` block or an HTML comment never reaches the model.
2. **The access layer** treats whatever does reach the model as untrusted: values from a document need the user's tick, and the intent judge never reads documents at all.

## Verdicts

Every document and page gets one verdict ([verdict.py](../../../source/packages/security/document_reader/reader/verdict.py)):

| Verdict | Meaning | What reaches the model |
|---|---|---|
| PASS | nothing found | the visible text |
| FLAG | something the user should know (hidden text with no payment details, a value to check by eye, text the injection model reads as an instruction) | nothing until the user clicks **Continue anyway** |
| REJECT | hidden payment details or instructions, instructions aimed at the AI, a known scam site | nothing at all; no text is stored |

Reasons never quote the document's text. Hidden text is named by kind only, so the reason itself cannot carry an injection.

## Pages

- [documents](documents/README.md): PDFs and pictures
- [web-pages](web-pages/README.md): links the user types
- [links](links/README.md): links found inside documents and pages, scam lists, reputation

## Where the reader runs

A separate server on 127.0.0.1:8001 ([document_reader](../../../source/packages/security/document_reader)), started by `./ethps start`. It keeps no documents: each checked one is sent to the chat server's store, and the page itself never sees a document's text, only its verdict and the payment values code found.

Back to [attack-resistance](../README.md).
