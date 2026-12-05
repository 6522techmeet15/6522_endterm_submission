import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  allowedOrigins,
  ChatServer,
  chatPortTakenMessage,
  type PortState,
  probeChatServer,
  PYTHON_MISSING_MESSAGE,
  START_FAILED_MESSAGE,
  TOKEN_MISSING_MESSAGE,
  UV_MISSING_MESSAGE,
} from "../../../apps/mcp/chat-server.mjs";

const TOKEN = "a".repeat(32);
/** A copy's root with packages/agent (where the server runs) and no Python environment in it. */
const root = () => {
  const dir = mkdtempSync(join(tmpdir(), "ethps-chat-"));
  mkdirSync(join(dir, "packages", "agent"), { recursive: true });
  return dir;
};
/** A process that runs until it is stopped, standing in for the chat server. */
const sleeper: [string, ...string[]] = [process.execPath, "-e", "setTimeout(() => {}, 60000)"];

/** A probe that answers from `states` per port ("none" for the rest), and "ours" on `started.port`. */
function fakeProbe(states: Record<number, PortState>, started: { port?: number } = {}) {
  return async (port: number): Promise<PortState> => (started.port === port ? "ours" : (states[port] ?? "none"));
}

const base = { token: TOKEN, webOrigins: ["http://127.0.0.1:5173"], pagePorts: [5180], startWaitMs: 5_000 };

describe("the chat server the wallet page reads the chain through (#466)", () => {
  it("uses a chat server that already runs with this token, and starts nothing", async () => {
    const chat = new ChatServer({ ...base, ports: [8000], root: root(), command: sleeper, probe: fakeProbe({ 8000: "ours" }) });
    expect(await chat.ensure()).toBeNull();
    expect(chat.owned).toBe(false);
    expect(chat.port).toBe(8000);
  });

  it("skips a port another program has, starts one on the next free port, and stops it", async () => {
    let answering = false;
    const probe = async (port: number): Promise<PortState> => (port === 8000 ? "other" : answering ? "ours" : "none");
    const chat = new ChatServer({ ...base, ports: [8000, 8010], root: root(), command: sleeper, probe });
    const ready = chat.ensure();
    setTimeout(() => (answering = true), 300);
    expect(await ready).toBeNull();
    expect(chat.port).toBe(8010);
    expect(chat.owned).toBe(true);
    chat.stop();
    expect(chat.owned).toBe(false);
  });

  it("says which ports are taken when every one is another program's", async () => {
    const chat = new ChatServer({ ...base, ports: [8000, 8010], root: root(), command: sleeper, probe: fakeProbe({ 8000: "other", 8010: "other" }) });
    expect(await chat.ensure()).toBe(chatPortTakenMessage([8000, 8010]));
  });

  it("asks for setup when the token or the Python packages are missing", async () => {
    expect(await new ChatServer({ ...base, token: "short", ports: [8000], root: root(), probe: fakeProbe({}) }).ensure()).toBe(TOKEN_MISSING_MESSAGE);
    // No command given: the real one, which needs packages/agent/.venv.
    expect(await new ChatServer({ ...base, ports: [8000], root: root(), probe: fakeProbe({}) }).ensure()).toBe(PYTHON_MISSING_MESSAGE);
  });

  it("reports a server that cannot be found or stops at once, and tries again on the next call", async () => {
    const missing = new ChatServer({ ...base, ports: [8000], root: root(), command: ["ethps-no-such-uv"], probe: fakeProbe({}) });
    expect(await missing.ensure()).toBe(UV_MISSING_MESSAGE);
    const quits = new ChatServer({ ...base, ports: [8000], root: root(), command: [process.execPath, "-e", "process.exit(1)"], probe: fakeProbe({}) });
    expect(await quits.ensure()).toBe(START_FAILED_MESSAGE);
    expect(await quits.ensure()).toBe(START_FAILED_MESSAGE); // a new try, not the cached failure
    expect(quits.owned).toBe(false);
  });

  it("lets the wallet page's addresses call it, besides the chat page's", () => {
    expect(allowedOrigins(["http://127.0.0.1:5173", "http://localhost:5173"], [5180, 5181])).toBe(
      "http://127.0.0.1:5173,http://localhost:5173,http://127.0.0.1:5180,http://localhost:5180,http://127.0.0.1:5181,http://localhost:5181",
    );
    expect(allowedOrigins(["http://127.0.0.1:5180"], [5180])).toBe("http://127.0.0.1:5180,http://localhost:5180");
  });

  it("tells our chat server (its token answers /health) from nothing and from another program", async () => {
    const server = createServer((req, res) => {
      const ours = req.url === "/health" && req.headers["x-chat-token"] === TOKEN;
      res.writeHead(ours ? 200 : 403, { "Content-Type": "application/json" }).end(ours ? '{"status":"ok"}' : "{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      expect(await probeChatServer(port, TOKEN)).toBe("ours");
      expect(await probeChatServer(port, "b".repeat(32))).toBe("other");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    expect(await probeChatServer(port, TOKEN)).toBe("none");
  });
});
