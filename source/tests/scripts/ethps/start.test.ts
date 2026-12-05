import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serviceDefs, stopAll, zkapiAwaitsPassword, zkapiCheckedHere, zkapiClientProblem } from "../../../scripts/ethps/start.mjs";

const TOKEN = "start-test-token-0123456789"; // synthetic
const SETTINGS = { "ports.ollama": 11434, "ports.anvil": 8545, "ports.chat_server": 8000, "ports.document_reader": 8001, "ports.web": 5173 };

const servers: Server[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

/** A local HTTP server answering every request with `reply(method, url, headers, body)` = [status, body]. */
async function fake(reply: (method: string, url: string, headers: Record<string, unknown>, body: string) => [number, string]): Promise<number> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const [status, text] = reply(req.method ?? "", req.url ?? "", req.headers, body);
      res.writeHead(status).end(text);
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as AddressInfo).port;
}

/** A port nothing listens on. */
async function closedPort(): Promise<number> {
  const port = await fake(() => [200, ""]);
  await new Promise((r) => servers.pop()?.close(r));
  return port;
}

function defs() {
  vi.stubEnv("CHAT_TOKEN", TOKEN);
  vi.stubEnv("READER_TOKEN", TOKEN);
  return serviceDefs(SETTINGS);
}

describe("ethps start: a service on the port is reused only when it is that ETHPS service (#92)", () => {
  it("the chat server and the reader must accept this setup's token", async () => {
    const health = (header: string) => (_m: string, url: string, h: Record<string, unknown>): [number, string] =>
      url === "/health" && h[header] === TOKEN ? [200, '{"status":"ok"}'] : [403, '{"error":"FORBIDDEN"}'];
    const chat = await fake(health("x-chat-token"));
    const reader = await fake(health("x-reader-token"));
    const d = defs();
    expect(await d["chat-server"].isOurs(chat)).toBe(true);
    expect(await d["document-reader"].isOurs(reader)).toBe(true);
    vi.stubEnv("CHAT_TOKEN", "another-setups-token-000");
    expect(await serviceDefs(SETTINGS)["chat-server"].isOurs(chat)).toBe(false);
  });

  it("Anvil must name itself: Hardhat or Ganache on the same port is not reused", async () => {
    const node = (version: string) => (): [number, string] => [200, JSON.stringify({ jsonrpc: "2.0", id: 1, result: version })];
    const d = defs();
    expect(await d.anvil.isOurs(await fake(node("anvil/v1.2.3")))).toBe(true);
    expect(await d.anvil.isOurs(await fake(node("HardhatNetwork/2.22.0/@ethereumjs/vm/7.0.0")))).toBe(false);
  });

  it("Ollama must answer its version route, and the page must have its title", async () => {
    const d = defs();
    expect(await d.ollama.isOurs(await fake((_m, url) => (url === "/api/version" ? [200, '{"version":"0.6.0"}'] : [404, ""])))).toBe(true);
    expect(await d.web.isOurs(await fake(() => [200, "<html><title>ETHPS wallet assistant</title></html>"]))).toBe(true);
    expect(await d.web.isOurs(await fake(() => [200, "<html><title>Some other app</title></html>"]))).toBe(false);
  });

  it("nothing listening is never ours", async () => {
    const port = await closedPort();
    const d = defs();
    for (const id of ["ollama", "anvil", "chat-server", "document-reader", "web"] as const) expect(await d[id].isOurs(port)).toBe(false);
  });

  it("runs Ollama on ports.ollama", () => {
    expect(serviceDefs().ollama.env(11500)).toEqual({ OLLAMA_HOST: "127.0.0.1:11500" });
  });
});

/** A Node child in its own process group, like the services `ethps start` spawns; ready once it prints. */
async function child(code: string): Promise<ChildProcess> {
  const c = spawn(process.execPath, ["-e", `${code}; console.log("ready"); setInterval(() => {}, 1000);`], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((r) => c.stdout?.once("data", r));
  return c;
}

describe.skipIf(process.platform === "win32")("ethps start: stopping (#92)", () => {
  it("SIGTERM first, so services can stop their own children", async () => {
    const c = await child("");
    const started = Date.now();
    await stopAll([c]);
    expect(c.signalCode).toBe("SIGTERM");
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it("waits for the whole service, not only its first process (pnpm → uv → python)", async () => {
    // The child starts a grandchild in its group that takes a second to stop, then exits at once itself.
    const code = `const g = require("node:child_process").spawn(process.execPath, ["-e", "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 1000)); setInterval(() => {}, 1000)"], { stdio: "ignore" });
       process.on("SIGTERM", () => process.exit(0)); console.log(g.pid); setInterval(() => {}, 1000);`;
    const c = spawn(process.execPath, ["-e", code], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    const grandchild = await new Promise<number>((r) => c.stdout?.once("data", (d) => r(Number(String(d).trim()))));
    await new Promise((r) => setTimeout(r, 300)); // let the grandchild install its SIGTERM handler
    await stopAll([c]);
    expect(() => process.kill(grandchild, 0)).toThrow();
  }, 15_000);

  it("then SIGKILL for a service that ignores SIGTERM", async () => {
    const c = await child('process.on("SIGTERM", () => {})');
    const exited = new Promise((r) => c.once("exit", (_code, signal) => r(signal)));
    await stopAll([c]); // sends SIGKILL after STOP_WAIT_MS and returns; `ethps start` exits right after
    expect(await exited).toBe("SIGKILL");
  }, 15_000);
});

describe("zkapiClientProblem (#200)", () => {
  const servers: Server[] = [];
  const close = () => Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))));
  const serve = async (status: number, body: string, type: string) => {
    const server = createServer((_req, res) => {
      res.writeHead(status, { "Content-Type": type });
      res.end(body);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    servers.push(server);
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  };
  afterEach(close);

  it("is null when /models returns a model list", async () => {
    expect(await zkapiClientProblem(await serve(200, '{"data":[{"id":"local/mock-model"}]}', "application/json"))).toBeNull();
  });

  it("says another program answers when it is a web page, an error or not a list", async () => {
    for (const [status, body, type] of [[200, "<html>a Docker container</html>", "text/html"], [404, "{}", "application/json"], [200, '{"models":[]}', "application/json"]] as const) {
      expect(await zkapiClientProblem(await serve(status, body, type))).toMatch(/not like an OpenAI-compatible server/);
    }
  });

  it("never asks a client on another machine itself while LLM_PROXY_URL is set: fetch here cannot use the proxy", async () => {
    const tor = { LLM_PROXY_URL: "socks5h://127.0.0.1:9050" };
    expect(zkapiCheckedHere("https://zkapi.invalid/v1", tor)).toBe(false);
    expect(await zkapiClientProblem("https://zkapi.invalid/v1", tor)).toBeNull(); // nothing listens there: asking would report it
    expect(zkapiCheckedHere("https://zkapi.invalid/v1", {})).toBe(true);
    for (const local of ["http://127.0.0.1:8797/v1", "http://localhost:8787/v1", "http://[::1]:8787/v1"]) expect(zkapiCheckedHere(local, tor)).toBe(true);
  });

  it("keeps the client's last answer while it answers slowly, and says nothing answers once it stops", async () => {
    // zkapi-clientd fetches zkAPI's catalog over the internet for every /models answer, often past the check's 2 s.
    let delay = 0;
    const server = createServer((_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"data":[{"id":"anthropic/claude-haiku-4.5"}]}');
      }, delay);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    servers.push(server);
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    expect(await zkapiClientProblem(url)).toBeNull();
    delay = 3000;
    expect(await zkapiClientProblem(url)).toBeNull(); // slow: still the client that answered
    server.closeAllConnections();
    await close();
    expect(await zkapiClientProblem(url)).toMatch(/Nothing answers/);
  }, 15_000);

  it("says nothing answers when nothing listens, and how to start it again", async () => {
    const url = await serve(200, "{}", "application/json");
    await close();
    const problem = await zkapiClientProblem(url);
    expect(problem).toMatch(/Nothing answers.*Start zkapi-clientd/);
    // The local test stack runs only on Linux x86-64: elsewhere its command would send the user the wrong way.
    if (process.platform === "linux" && process.arch === "x64") expect(problem).toMatch(/ethps zkapi up.*after a reboot/);
    else expect(problem).not.toMatch(/zkapi up/);
  });
});

describe("zkapiAwaitsPassword: the client ETHPS runs, installed and waiting for its password", () => {
  const yes = () => true;
  const no = () => false;
  it("only then hides the 'nothing answers' warning, since the password note says what to do", () => {
    expect(zkapiAwaitsPassword({ isSupported: yes, installed: yes, saved: no })).toBe(true);
    expect(zkapiAwaitsPassword({ isSupported: yes, installed: yes, saved: yes })).toBe(false); // saved: a real problem shows
    expect(zkapiAwaitsPassword({ isSupported: yes, installed: no, saved: no })).toBe(false); // not installed: setup's message
    expect(zkapiAwaitsPassword({ isSupported: no, installed: no, saved: no })).toBe(false); // no build: a client the user runs
  });
});
