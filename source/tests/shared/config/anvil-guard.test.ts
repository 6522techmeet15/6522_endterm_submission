import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { request, type Server } from "node:http";
import { connect } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { anvilGuardRefusal, freeLoopbackPort, startAnvilGuard, waitForAnvil } from "../../../packages/shared/config/anvil-guard.mjs";
import { ANVIL_CHAIN_ID, anvilArgs, anvilRpcUrl } from "../../../packages/shared/config/local-chain.mjs";

const cases = JSON.parse(readFileSync(new URL("../../../packages/contracts/http-guard/cases.json", import.meta.url), "utf8")) as {
  port: number;
  hosts: { allowed: string[]; refused: string[] };
};
const CHAIN_ID = `0x${ANVIL_CHAIN_ID.toString(16)}`;
const hasAnvil = spawnSync("anvil", ["--version"], { stdio: "ignore" }).status === 0;

describe("anvilGuardRefusal", () => {
  it.each(cases.hosts.allowed)("allows Host %j", (host) => expect(anvilGuardRefusal({ host }, cases.port)).toBeNull());
  it.each(cases.hosts.refused)("refuses Host %j", (host) => expect(anvilGuardRefusal({ host }, cases.port)).toBe("host"));

  it("lets through programs (no Origin) and wallet extensions, and refuses every web page", () => {
    const host = `127.0.0.1:${cases.port}`;
    expect(anvilGuardRefusal({ host }, cases.port)).toBeNull();
    for (const origin of ["chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn", "moz-extension://1234", "safari-web-extension://abc"]) {
      expect(anvilGuardRefusal({ host, origin }, cases.port)).toBeNull();
    }
    // The wallet page too: it goes through the chat server's /rpc relay, never to the chain directly.
    for (const origin of ["https://evil.example", "http://localhost:5173", "http://127.0.0.1:8545", "null", "", "not a url"]) {
      expect(anvilGuardRefusal({ host, origin }, cases.port)).toBe("origin");
    }
  });
});

describe.skipIf(!hasAnvil)("the guard in front of a real Anvil", () => {
  let anvil: ChildProcess;
  let guard: Server;
  let port = 0;
  let internalPort = 0;

  beforeAll(async () => {
    internalPort = await freeLoopbackPort();
    anvil = spawn("anvil", [...anvilArgs(internalPort, null), "--silent"], { stdio: "ignore" });
    expect(await waitForAnvil(anvilRpcUrl(internalPort), 30_000)).toBe(true);
    port = await freeLoopbackPort();
    guard = await startAnvilGuard({ port, upstreamPort: internalPort });
  }, 40_000);

  afterAll(() => {
    guard?.close();
    anvil?.kill();
  });

  function post(headers: Record<string, string>): Promise<{ status: number; body: string; acao: unknown }> {
    return new Promise((resolve, reject) => {
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] });
      const req = request({ host: "127.0.0.1", port, method: "POST", path: "/", headers: { Host: `127.0.0.1:${port}`, "Content-Type": "application/json", ...headers } }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text, acao: res.headers["access-control-allow-origin"] }));
      });
      req.on("error", reject);
      req.end(body);
    });
  }

  /** The first line of Anvil's answer to a WebSocket handshake, and for a 101 the answer to eth_chainId. */
  function websocket(headers: Record<string, string>): Promise<{ statusLine: string; reply: string }> {
    return new Promise((resolve, reject) => {
      const socket = connect(port, "127.0.0.1", () => {
        const lines = ["GET / HTTP/1.1", `Host: 127.0.0.1:${port}`, "Upgrade: websocket", "Connection: Upgrade", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version: 13"];
        for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
        socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      });
      let data = Buffer.alloc(0);
      let statusLine = "";
      const done = (reply: string) => {
        socket.destroy();
        resolve({ statusLine, reply });
      };
      socket.on("data", (chunk: Buffer) => {
        data = Buffer.concat([data, chunk]);
        if (!statusLine) {
          const end = data.indexOf("\r\n\r\n");
          if (end < 0) return;
          statusLine = data.subarray(0, data.indexOf("\r\n")).toString();
          data = data.subarray(end + 4);
          if (!statusLine.includes(" 101 ")) return done("");
          // A masked text frame with the request (client frames must be masked).
          const payload = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "eth_chainId", params: [] }));
          const mask = Buffer.from([1, 2, 3, 4]);
          const masked = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]!));
          socket.write(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]));
        }
        // An unmasked server text frame shorter than 126 bytes: 2 header bytes, then the text.
        if (data.length >= 2 && data.length >= 2 + (data[1]! & 0x7f)) done(data.subarray(2, 2 + (data[1]! & 0x7f)).toString());
      });
      socket.on("error", reject);
      socket.on("close", () => resolve({ statusLine, reply: "" }));
    });
  }

  it("passes on a program's JSON-RPC call", async () => {
    const r = await post({});
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body).result).toBe(CHAIN_ID);
  });

  it("passes on MetaMask's (a wallet extension's) call", async () => {
    const r = await post({ Origin: "chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn" });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body).result).toBe(CHAIN_ID);
  });

  it("refuses a website, and gives it no CORS header", async () => {
    const r = await post({ Origin: "https://evil.example" });
    expect(r.status).toBe(403);
    expect(r.acao).toBeUndefined();
  });

  it("refuses a DNS-rebinding Host", async () => {
    expect((await post({ Host: `evil.example:${port}` })).status).toBe(403);
  });

  it("refuses a website's WebSocket, which CORS does not cover", async () => {
    const r = await websocket({ Origin: "https://evil.example" });
    expect(r.statusLine).toContain(" 403 ");
  });

  it("joins an allowed WebSocket to Anvil's", async () => {
    const r = await websocket({});
    expect(r.statusLine).toContain(" 101 ");
    expect(JSON.parse(r.reply)).toMatchObject({ id: 7, result: CHAIN_ID });
  });
});
