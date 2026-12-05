/* global Buffer, URL, console */
/**
 * The control server behind Settings > System (#166): `ethps start` runs it on 127.0.0.1:<ports.control>
 * so the page can show what runs and change the model or network, or stop ETHPS, without a terminal.
 *
 * It can change the model and install software, so only the page `ethps start` started may use it:
 *   - it listens on 127.0.0.1 only, and the Host header must name that address (no DNS rebinding);
 *   - the Origin header must be one of the page's own addresses (web.origins);
 *   - every request carries X-Control-Token: a random value made for this run, handed only to the page's
 *     process (VITE_CONTROL_TOKEN), kept in memory and never written to disk;
 *   - bodies are small JSON objects.
 * It is never a tool the chat model can call: the page reaches it from the Settings dialog only.
 */
import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

export const TOKEN_HEADER = "X-Control-Token";
export const MAX_BODY_BYTES = 4096;

const sameSecret = (a, b) => {
  const x = Buffer.from(String(a ?? ""));
  const y = Buffer.from(String(b ?? ""));
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
};

/**
 * Why a request is refused, or null when it may go on: { status, error }. `preflight` requests (OPTIONS)
 * are checked for Host and Origin only, since a browser sends no token with them. `origins` is a list, or
 * a function that returns it (the page's port can change while ETHPS runs).
 */
/** An error's code (EADDRINUSE) or class name (TypeError), for a log line: never its message, which may carry values (#353). */
export function errorName(err) {
  const code = err && typeof err === "object" ? err.code : undefined;
  if (typeof code === "string" && /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(code)) return code;
  const name = err instanceof Error ? err.name : typeof err;
  return /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(name) ? name : "Error";
}

export function refusal(req, { port, token, origins }, preflight = false) {
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!hosts.includes(String(req.headers.host ?? "").toLowerCase())) return { status: 403, error: "WRONG_HOST" };
  const allowed = typeof origins === "function" ? origins() : origins;
  if (!allowed.includes(req.headers.origin)) return { status: 403, error: "WRONG_ORIGIN" };
  if (!preflight && !sameSecret(req.headers[TOKEN_HEADER.toLowerCase()], token)) return { status: 403, error: "WRONG_TOKEN" };
  return null;
}

function readBody(req) {
  return new Promise((resolveBody) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk); // past the limit: read on (to answer), keep nothing
    });
    req.on("end", () => {
      if (size > MAX_BODY_BYTES) return resolveBody({ error: "TOO_LARGE" });
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) return resolveBody({ body: {} });
      try {
        const body = JSON.parse(text);
        resolveBody(body && typeof body === "object" && !Array.isArray(body) ? { body } : { error: "NOT_AN_OBJECT" });
      } catch {
        resolveBody({ error: "NOT_JSON" });
      }
    });
  });
}

/**
 * The server. `routes`: { "GET /status": () => reply, "POST /model": (body) => reply, … } where a reply is
 * [status, json] (or a promise of one). Call `.listen(port, "127.0.0.1")` on the result.
 */
export function createControlServer(options) {
  return createServer(controlHandler(options));
}

/** The request handler of createControlServer, for a server that also serves other paths (the setup page, #164). */
export function controlHandler({ port, token, origins, routes }) {
  return async (req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const cors = { "Access-Control-Allow-Origin": req.headers.origin ?? "", Vary: "Origin" };
    const send = (status, json) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors });
      res.end(JSON.stringify(json));
    };
    if (req.method === "OPTIONS") {
      const refused = refusal(req, { port, token, origins }, true);
      if (refused) return send(refused.status, { error: refused.error });
      res.writeHead(204, {
        ...cors,
        "Access-Control-Allow-Methods": "GET, POST",
        "Access-Control-Allow-Headers": `${TOKEN_HEADER}, Content-Type`,
        "Access-Control-Max-Age": "600",
      });
      return res.end();
    }
    const refused = refusal(req, { port, token, origins });
    if (refused) return send(refused.status, { error: refused.error });
    const route = routes[`${req.method} ${path}`];
    if (!route) return send(404, { error: "NOT_FOUND" });
    let body = {};
    if (req.method === "POST") {
      if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return send(415, { error: "JSON_ONLY" });
      const read = await readBody(req);
      if (read.error) return send(read.error === "TOO_LARGE" ? 413 : 400, { error: read.error });
      body = read.body;
    }
    try {
      const [status, json] = await route(body);
      send(status, json);
    } catch (err) {
      // The page gets fixed text; the terminal gets the route and the error's code or class, never its message (#353).
      console.error(`ethps control server: ${req.method} ${path} failed (${errorName(err)}).`);
      send(500, { error: "FAILED", message: "The control server could not do that. Try again; if it keeps failing, run ./ethps stop and then ./ethps start." });
    }
  };
}
