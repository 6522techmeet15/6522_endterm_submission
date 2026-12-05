# Local servers

[docs](../../README.md) > [attack-resistance](../README.md) > local-servers

ETHPS's servers listen on 127.0.0.1, but that alone does not protect them: any website you have open can make your browser send requests to 127.0.0.1. These checks keep other sites and programs out.

## Every request

The chat server, the document reader and the MCP bridge run the same checks first ([http_guard.py](../../../source/packages/agent/server_common/http_guard.py); a TypeScript copy for the MCP bridge; shared rules and test cases in [packages/contracts/http-guard](../../../source/packages/contracts/http-guard)):

| Check | Stops |
|---|---|
| The `Host` header must be a loopback name with the server's own port | **DNS rebinding**: a page on evil.example that re-points its name to 127.0.0.1 still sends `Host: evil.example` |
| An `Origin` header, if present, must be one of the page's own addresses (`web.origins`, never `*`) | other websites calling the API from your browser |
| The server's shared token, compared in constant time | other programs and pages that do not have it |
| JSON media type | form posts from other pages that skip CORS preflight |

Error bodies are fixed text and never echo request data or exception details.

## The local chain and the CoW order book

Anvil has no access check of its own and answers every caller, over HTTP and over a WebSocket, which CORS does not cover at all. So on the local chain:

- **Anvil** runs with `--no-cors` on a free internal port that is new on each start and never written anywhere. A guard takes `ports.anvil`, the chain's only advertised address, and passes a request on only when the `Host` header is a loopback name with its port, and the request has no `Origin` (a program on this computer) or comes from a browser extension such as MetaMask. A web page is refused; the wallet page reaches the chain through the chat server's `/rpc` relay. WebSocket connections get the same checks ([anvil-guard.mjs](../../../source/packages/shared/config/anvil-guard.mjs)).
- **The local CoW order book** checks `Host` and `Origin` like the other servers, and answers only the wallet pages.

What the guard cannot stop: a program on this computer, or a page that finds the internal port by trying every port.

## Limits

Requests per minute and at once, per server: 20 chats per minute and 2 at a time, 10 documents per minute and 4 at a time, and separate limits for the chain relay, the light client and Etherscan ([ethps.toml](../../../source/ethps.toml) `[rate_limits]`). More get "too many requests" or "busy" at once, instead of another model run.

## The control server

Settings > System can change the model, install software and stop ETHPS, so its control server is stricter: loopback only, Host and Origin checked, and a token made for that run of `ethps start`, never saved. Only the page that `ethps start` opened may use it ([control.mjs](../../../source/scripts/ethps/control.mjs)).

## The page

- A Content Security Policy allows only the page's own scripts and a fixed list of addresses to connect to ([page-server.ts](../../../source/packages/shared/config/page-server.ts)).
- The page servers serve only the page's code from disk (`apps/web`, `packages`, `node_modules`) and never the data folder: databases, session keys, local settings and `.ethps-local` are refused wherever they sit ([page-server.ts](../../../source/packages/shared/config/page-server.ts)). In a clone the data folder is the repository, and the dev server's default would have served them to any program on this computer.
- The servers that serve the page (the dev server, `vite preview` and the MCP page server) send no CORS headers, so no other site can read the page's files through your browser. The chat server and the document reader set their own CORS headers for the page's addresses only (`web.origins`).
- No HTML is made from strings except the model's replies, through one sanitising Markdown component.
- The app's messages never look like the model's text, so the model cannot fake a card or a warning.

## The installed code

An AI assistant working in the repository could edit the code that checks it. The installed copy is read-only and checked against a hash of every file; a changed file stops it ([install-and-updates](../../user-control/install-and-updates/README.md)).

## The repository

CI runs type checks, lint, all tests with coverage minimums, the document reader's sandbox tests with every sandbox installed, and a secret scan, after every push to `dev` (each merged pull request) and by hand. A git hook checks that new error messages say what failed and how to fix it.

The data these servers keep on disk, and who can read it, is in [security](../security/README.md#data-on-this-computer).

Back to [attack-resistance](../README.md).
