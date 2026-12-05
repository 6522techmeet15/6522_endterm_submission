import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createControlServer, errorName, MAX_BODY_BYTES, refusal, TOKEN_HEADER } from "../../../scripts/ethps/control.mjs";

const TOKEN = "control-test-token-0123456789"; // synthetic
const PAGE = "http://localhost:5173";

describe("ethps control server: only the page ethps started may use it (#166)", () => {
  const opts = { port: 8002, token: TOKEN, origins: [PAGE, "http://127.0.0.1:5173"] };
  const req = (headers: Record<string, string>) => ({ headers: { host: "127.0.0.1:8002", origin: PAGE, "x-control-token": TOKEN, ...headers } });

  it("accepts the page with this run's token, at 127.0.0.1 or localhost", () => {
    expect(refusal(req({}), opts)).toBeNull();
    expect(refusal(req({ host: "localhost:8002" }), opts)).toBeNull();
  });

  it("refuses another Host (DNS rebinding), another page, and a wrong or missing token", () => {
    expect(refusal(req({ host: "evil.example:8002" }), opts)?.error).toBe("WRONG_HOST");
    expect(refusal(req({ host: "127.0.0.1:9999" }), opts)?.error).toBe("WRONG_HOST");
    expect(refusal(req({ origin: "http://evil.example" }), opts)?.error).toBe("WRONG_ORIGIN");
    expect(refusal({ headers: { host: "127.0.0.1:8002", "x-control-token": TOKEN } }, opts)?.error).toBe("WRONG_ORIGIN");
    expect(refusal(req({ "x-control-token": "nope" }), opts)?.error).toBe("WRONG_TOKEN");
    expect(refusal(req({ "x-control-token": "" }), { ...opts, token: "" })?.error).toBe("WRONG_TOKEN");
  });

  it("checks a preflight's Host and Origin, which carry no token, and takes origins from a function", () => {
    expect(refusal(req({ "x-control-token": "" }), opts, true)).toBeNull();
    expect(refusal(req({ origin: "http://evil.example" }), opts, true)?.error).toBe("WRONG_ORIGIN");
    expect(refusal(req({ origin: "http://localhost:5174" }), { ...opts, origins: () => ["http://localhost:5174"] })).toBeNull();
  });
});

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

async function serve(routes: Record<string, (body: Record<string, unknown>) => [number, unknown] | Promise<[number, unknown]>>) {
  const server = createControlServer({ port: 0, token: TOKEN, origins: [PAGE], routes });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  // The Host check needs the real port: rebuild with it.
  server.removeAllListeners("request");
  const real = createControlServer({ port, token: TOKEN, origins: [PAGE], routes });
  server.on("request", (...args) => real.emit("request", ...args));
  return (path: string, init: RequestInit = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers: { Origin: PAGE, [TOKEN_HEADER]: TOKEN, ...(init.headers as Record<string, string>) } });
}

describe("ethps control server: requests (#166)", () => {
  it("answers a route with JSON and the page's CORS header, and 404 for anything else", async () => {
    const call = await serve({ "GET /status": () => [200, { mode: "background" }] });
    const r = await call("/status");
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBe(PAGE);
    expect(await r.json()).toEqual({ mode: "background" });
    expect((await call("/nothing")).status).toBe(404);
  });

  it("answers the browser's preflight without a token", async () => {
    const call = await serve({});
    const r = await call("/model", { method: "OPTIONS", headers: { [TOKEN_HEADER]: "" } });
    expect(r.status).toBe(204);
    expect(r.headers.get("access-control-allow-headers")).toContain(TOKEN_HEADER);
  });

  it("passes a JSON object body on, and refuses other bodies", async () => {
    const seen: unknown[] = [];
    const call = await serve({ "POST /model": (body) => (seen.push(body), [202, { accepted: true }]) });
    const post = (body: string, type = "application/json") => call("/model", { method: "POST", headers: { "Content-Type": type }, body });
    expect((await post('{"provider":"ollama"}')).status).toBe(202);
    expect(seen).toEqual([{ provider: "ollama" }]);
    expect((await post("provider=ollama", "application/x-www-form-urlencoded")).status).toBe(415);
    expect((await post("[1,2]")).status).toBe(400);
    expect((await post("{not json")).status).toBe(400);
    expect((await post(JSON.stringify({ x: "a".repeat(MAX_BODY_BYTES) }))).status).toBe(413);
    expect(seen).toHaveLength(1);
  });

  it("refuses a request without the token before any route runs", async () => {
    let ran = false;
    const call = await serve({ "POST /stop": () => ((ran = true), [202, {}]) });
    const r = await call("/stop", { method: "POST", headers: { [TOKEN_HEADER]: "guess", "Content-Type": "application/json" }, body: "{}" });
    expect(r.status).toBe(403);
    expect(ran).toBe(false);
  });

  it("a failing route answers 500 with a message, not a stack trace", async () => {
    const call = await serve({
      "GET /status": () => {
        throw new Error("/home/someone/secret path");
      },
    });
    const r = await call("/status");
    expect(r.status).toBe(500);
    expect(JSON.stringify(await r.json())).not.toContain("secret");
  });

  it("logs a failing route with its path and error class, never the message (#353)", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const call = await serve({
        "GET /status": () => {
          throw new TypeError("/home/someone/secret path");
        },
      });
      expect((await call("/status")).status).toBe(500);
      expect(logged).toHaveBeenCalledOnce();
      const line = String(logged.mock.calls[0]?.[0]);
      expect(line).toContain("GET /status");
      expect(line).toContain("TypeError");
      expect(line).not.toContain("secret");
    } finally {
      logged.mockRestore();
    }
  });
});

describe("errorName: what a log line may say about an error (#353)", () => {
  it("prefers a system error's code, then the class name, and never the message", () => {
    expect(errorName(Object.assign(new Error("listen EADDRINUSE: address already in use 127.0.0.1:8002"), { code: "EADDRINUSE" }))).toBe("EADDRINUSE");
    expect(errorName(new RangeError("secret"))).toBe("RangeError");
    expect(errorName("a thrown string with secret")).toBe("string");
    expect(errorName(Object.assign(new Error("x"), { code: "not a code; secret" }))).toBe("Error");
    expect(errorName(undefined)).toBe("undefined");
  });
});
