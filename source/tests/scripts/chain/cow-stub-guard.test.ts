import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cowStubOrigins, serveCowStub, type CowStub } from "../../../scripts/chain/cow-orderbook-stub.js";

const PAGE = "http://localhost:5173";

// Only the HTTP wrapper is under test: a stub that answers every request with 200.
const fakeStub = { fetch: async () => new Response(JSON.stringify("ok"), { status: 200, headers: { "Content-Type": "application/json" } }) } as unknown as CowStub;

let server: ReturnType<typeof serveCowStub>;
let port = 0;

beforeAll(async () => {
  // Port 0 would be refused by the Host check (it names the real port), so take a free one first.
  server = serveCowStub(fakeStub, 0, [PAGE]);
  await new Promise((r) => server.once("listening", r));
  port = (server.address() as AddressInfo).port;
  await new Promise((r) => server.close(r));
  server = serveCowStub(fakeStub, port, [PAGE]);
  await new Promise((r) => server.once("listening", r));
});

afterAll(() => new Promise((r) => server.close(r)));

function send(method: string, headers: Record<string, string>): Promise<{ status: number; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path: "/api/v1/version", headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("the local CoW order book's HTTP checks", () => {
  it("answers the wallet page, and lets only that page read the answer", async () => {
    const r = await send("GET", { Origin: PAGE });
    expect(r.status).toBe(200);
    expect(r.headers["access-control-allow-origin"]).toBe(PAGE);
  });

  it("answers the wallet page's CORS preflight", async () => {
    const r = await send("OPTIONS", { Origin: PAGE, "Access-Control-Request-Method": "POST" });
    expect(r.status).toBe(200);
    expect(r.headers["access-control-allow-origin"]).toBe(PAGE);
  });

  it("answers curl and scripts (no Origin), without CORS headers", async () => {
    const r = await send("POST", {});
    expect(r.status).toBe(200);
    expect(r.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("refuses any other website, preflight included", async () => {
    for (const method of ["GET", "POST", "OPTIONS"]) {
      const r = await send(method, { Origin: "https://evil.example" });
      expect(r.status).toBe(403);
      expect(r.headers["access-control-allow-origin"]).toBeUndefined();
    }
  });

  it("refuses a Host that is not this server's loopback address (DNS rebinding)", async () => {
    for (const host of [`evil.example:${port}`, "127.0.0.1", `127.0.0.1:${port + 1}`]) {
      expect((await send("GET", { Host: host })).status).toBe(403);
    }
  });
});

describe("cowStubOrigins", () => {
  it("allows web.origins and the web and MCP pages on every port they may use", () => {
    const origins = cowStubOrigins({
      "web.origins": ["http://localhost:5173"],
      "ports.web": 5173,
      "fallback_ports.web": [5174],
      "ports.mcp": 5180,
      "fallback_ports.mcp": [5181],
    });
    for (const o of ["http://localhost:5173", "http://127.0.0.1:5174", "http://localhost:5180", "http://127.0.0.1:5181"]) expect(origins).toContain(o);
    expect(origins).not.toContain("*");
  });
});
