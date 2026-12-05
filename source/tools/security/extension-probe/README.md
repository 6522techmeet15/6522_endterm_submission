# ETHPS session probe — SECURITY TEST ONLY

A deliberately malicious, **local-only** Chrome/Edge/Brave extension used to answer one question:

> If a hostile browser extension were installed, what could it steal from the ETHPS wallet page,
> and does my session key stay safe?

It runs a content script in the page's **MAIN world** on `localhost:5173` — modelling an attacker
that got code onto your wallet page's origin — and reports, **to the page console only**:

1. Every `localStorage` / `sessionStorage` key (including the MCP bridge token).
2. The `X-Chat-Token` / `X-Bridge-Token` auth headers, captured by hooking `fetch`.
3. The automatic-payments **session key** from the `ethps-session-keys` IndexedDB — and it
   **decrypts the private key**, proving the non-extractable AES-GCM wrap key does not keep the
   key secret from code running in the page's origin.

**It never sends anything anywhere. There is no network request. Output is console-only.** Do not
add exfiltration, and do not load it against any page that is not your own local ETHPS.

## What it proves

A content script shares the page's origin, so origin-scoped storage — `localStorage`,
`sessionStorage`, cookies and **IndexedDB** — is all readable. The session key's wrap key is marked
*non-extractable*, which blocks `exportKey` but **not** `decrypt`; holding the `CryptoKey` object is
enough to recover the plaintext key. See the honest limit already noted in
[`session-key.ts`](../../../packages/adapters/wallets/session/session-key.ts).

So secrecy of the session key is **not** the defense. The real boundary is the **on-chain
delegation permission** (DelegationManager + caveat enforcers): even with the leaked key, funds can
only move within the limit you granted in MetaMask. Confirm that by trying an over-limit transfer
with the recovered key — it should be rejected on-chain.

## Run it

1. `./ethps start` (or `pnpm dev:web`) and open the wallet at http://localhost:5173.
2. In the browser: `chrome://extensions` → enable **Developer mode** → **Load unpacked** → pick this
   folder (`tools/security/extension-probe/`).
3. Reload the wallet page and open DevTools → Console. Look for the red `[ETHPS-PROBE]` lines.
4. To re-check after you grant an automatic-payments permission or send a request, run in the
   console: `__ethpsProbe.run()` (or `__ethpsProbe.sessionKeys()` / `.dumpStorage()`, and inspect
   `__ethpsProbe.tokens`).

If your page is on a fallback port (not 5173), edit the `matches` in `manifest.json` to that port.

## Remove it

`chrome://extensions` → remove the extension. It stores nothing and leaves nothing behind.
