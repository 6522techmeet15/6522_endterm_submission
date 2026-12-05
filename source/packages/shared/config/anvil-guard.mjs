/* global URL, fetch, AbortSignal, setTimeout */
// The guard in front of the local chain. Plain JavaScript with Node built-ins only, like local-chain.mjs,
// so `pnpm anvil` runs it as it is and the MCP server imports it.
//
// Anvil has no access check of its own: any website the user has open can make the browser call
// 127.0.0.1, and Anvil answers every caller, over HTTP (CORS * unless --no-cors) and over its WebSocket
// (which CORS does not cover at all). So Anvil listens on a free internal port, and this guard takes
// ports.anvil, the chain's only advertised address. Like the other local servers
// (packages/agent/server_common/http_guard.py), it passes a request on only when:
// - the Host header names this guard by a loopback name and its port (stops DNS rebinding);
// - it has no Origin header (a program on this computer: the chat server's relay, the MCP server, the
//   deploy scripts, curl), or its Origin is a browser extension (MetaMask). A web page is refused: the
//   wallet page reaches the chain through the chat server's /rpc relay, never directly.
// WebSocket connections get the same checks before they are joined to Anvil's.
//
// What it cannot stop: a program on this computer, or a page that finds the internal port by trying
// every port. The internal port is new on each start and never written anywhere.

import { readFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { connect, createServer as createNetServer } from "node:net";
import { ANVIL_HOST } from "./local-chain.mjs";

const RULES = JSON.parse(readFileSync(new URL("../../contracts/http-guard/rules.json", import.meta.url), "utf8"));

/** Origins of browser extensions (MetaMask), the only browser callers let through. */
export const EXTENSION_ORIGIN_SCHEMES = Object.freeze(["chrome-extension:", "moz-extension:", "safari-web-extension:"]);

/**
 * Why a request to the guard on `port` is refused, or null. `headers` as Node gives them (lower-case keys).
 * @param {Record<string, string | string[] | undefined>} headers
 * @param {number} port
 * @returns {"host" | "origin" | null}
 */
export function anvilGuardRefusal(headers, port) {
  const host = String(headers.host ?? "").trim().toLowerCase();
  if (!RULES.loopbackHostnames.some((name) => host === `${name}:${port}`)) return "host";
  const origin = headers.origin;
  if (origin === undefined) return null;
  if (typeof origin !== "string") return "origin";
  let scheme;
  try {
    scheme = new URL(origin).protocol;
  } catch {
    return "origin";
  }
  return EXTENSION_ORIGIN_SCHEMES.includes(scheme) ? null : "origin";
}

const REFUSED_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: null,
  error: { code: -32001, message: "Only programs on this computer and wallet extensions may use the local test chain." },
});

/** A free port on 127.0.0.1 for Anvil to listen on behind the guard. */
export function freeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once("error", reject);
    probe.listen(0, ANVIL_HOST, () => {
      const { port } = /** @type {import("node:net").AddressInfo} */ (probe.address());
      probe.close(() => resolve(port));
    });
  });
}

/**
 * The guard on 127.0.0.1:`port`, passing allowed requests on to Anvil on 127.0.0.1:`upstreamPort`.
 * Resolves once it listens; rejects with the listen error (EADDRINUSE: another program has `port`).
 * @param {{ port: number, upstreamPort: number }} options
 * @returns {Promise<import("node:http").Server>}
 */
export function startAnvilGuard({ port, upstreamPort }) {
  const upstreamHost = `${ANVIL_HOST}:${upstreamPort}`;
  const server = createServer((req, res) => {
    if (anvilGuardRefusal(req.headers, port)) {
      req.resume();
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(REFUSED_BODY);
      return;
    }
    // Anvil runs with --no-cors and answers the Origin it gets; the Host it gets is its own.
    const upstream = request(
      { host: ANVIL_HOST, port: upstreamPort, method: req.method, path: req.url, headers: { ...req.headers, host: upstreamHost } },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
      },
    );
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502, { "Content-Type": "application/json" });
      res.end();
    });
    req.pipe(upstream);
  });

  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    if (anvilGuardRefusal(req.headers, port)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const upstream = connect(upstreamPort, ANVIL_HOST, () => {
      // The handshake as the client sent it, with Anvil's own Host.
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        lines.push(`${name}: ${name.toLowerCase() === "host" ? upstreamHost : req.rawHeaders[i + 1]}`);
      }
      upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length > 0) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("close", () => upstream.destroy());
    upstream.on("close", () => socket.destroy());
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, ANVIL_HOST, () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}

/**
 * true once Anvil answers eth_chainId at `url` (its internal address), false after `timeoutMs`.
 * @param {string} url
 * @param {number} timeoutMs
 * @param {() => boolean} [gaveUp] true stops waiting early (Anvil exited)
 */
export async function waitForAnvil(url, timeoutMs, gaveUp = () => false) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !gaveUp()) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
        signal: AbortSignal.timeout(1000),
      });
      if (res.ok) return true;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}
