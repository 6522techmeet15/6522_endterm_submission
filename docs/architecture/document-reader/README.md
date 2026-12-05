# Document reader

[docs](../../README.md) > [architecture](../README.md) > document-reader

A separate Python server on 127.0.0.1:8001 ([reader](../../../source/packages/security/document_reader/reader)) that opens untrusted files and links so nothing else has to.

| Part | Folder |
|---|---|
| HTTP side, guard, health | [server.py](../../../source/packages/security/document_reader/reader/server.py), [routes.py](../../../source/packages/security/document_reader/reader/routes.py) |
| Isolation levels and the worker | [sandbox.py](../../../source/packages/security/document_reader/reader/sandbox.py), [worker.py](../../../source/packages/security/document_reader/reader/worker.py) |
| PDFs and pictures: drawing, OCR, visibility, compare, findings | [documents](../../../source/packages/security/document_reader/reader/documents) |
| OCR and image decoding in WebAssembly | [pictures_wasm](../../../source/packages/security/document_reader/pictures_wasm), [wasm.py](../../../source/packages/security/document_reader/reader/wasm.py) |
| Web pages: fetch, WebAssembly parse, JavaScript pages via the browser | [web](../../../source/packages/security/document_reader/reader/web), [browser](../../../source/packages/security/document_reader/reader/browser) |
| Links: checks, scam list, reputation, network guard | [links](../../../source/packages/security/document_reader/reader/links) |
| Text checks, including the injection model ([injection_model](../../../source/packages/security/document_reader/injection_model)) | [checks](../../../source/packages/security/document_reader/reader/checks) |
| Payment values found by code | [payment_values.py](../../../source/packages/security/document_reader/reader/payment_values.py) |
| Web-injection corpus runner and containment | [web_defense](../../../source/packages/security/document_reader/web_defense) |
| Container image | [Dockerfile](../../../source/packages/security/document_reader/Dockerfile) |

It keeps no documents. Each checked one is sent to the chat server's store with its own token (`DOCUMENT_STORE_TOKEN`), which the page never has. It cannot reach the wallet.

How it works: [malicious content](../../attack-resistance/malicious-content/README.md).

Back to [architecture](../README.md).
