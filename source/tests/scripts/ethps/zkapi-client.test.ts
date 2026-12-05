import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUNDLE_ENV,
  builtFor,
  bundleProblems,
  approveWithdrawal,
  clientStatus,
  installBundle,
  noise,
  passwordFile,
  passwordProblem,
  passwordSaved,
  PIN,
  platformKey,
  profileDir,
  quoteWithdrawal,
  relayUrl,
  savePassword,
  // @ts-expect-error -- plain .mjs module
} from "../../../scripts/ethps/zkapi-client.mjs";
// @ts-expect-error -- plain .mjs module
import { servicesFor } from "../../../scripts/ethps/plan.mjs";

const tmp = (name: string) => mkdtempSync(join(tmpdir(), `ethps-zkapi-${name}-`));
const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

/** A local HTTP server answering `routes` ({ "/path": [status, json] }); resolves to its port. */
async function fake(routes: Record<string, [number, unknown]>, seen: Record<string, string | undefined>[] = []): Promise<number> {
  const server = createServer((req, res) => {
    seen.push({ path: req.url, auth: req.headers.authorization, management: req.headers["x-oa-management-token"] as string | undefined });
    const [status, json] = routes[req.url ?? ""] ?? [404, {}];
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(json));
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as AddressInfo).port;
}

describe("the zkAPI client ETHPS installs (zkapi-client.mjs)", () => {
  it("offers a bundle exactly where zkapi-bundle.json has one, and none for Windows", () => {
    expect(platformKey("linux", "x64")).toBe("linux-x64");
    expect(platformKey("darwin", "arm64")).toBe(PIN.platforms["darwin-arm64"] ? "darwin-arm64" : null);
    expect(platformKey("darwin", "x64")).toBe(PIN.platforms["darwin-x64"] ? "darwin-x64" : null);
    expect(platformKey("win32", "x64")).toBeNull();
    expect(builtFor()).toMatch(/Linux x86-64/);
    expect(PIN.network).toBe("sepolia");
    expect(Object.keys(PIN.platforms["linux-x64"].files)).toEqual(expect.arrayContaining(["zkapi-clientd", "zkapi-walletd", "setup/manifest.json", "setup/request.pk"]));
  });

  it("finds a bundle's missing and changed files against the pinned hashes", () => {
    const dir = tmp("bundle");
    writeFileSync(join(dir, "zkapi-clientd"), "not the client");
    const problems = bundleProblems(dir, "linux-x64") as { file: string; problem: string }[];
    expect(problems).toContainEqual({ file: "zkapi-clientd", problem: "changed" });
    expect(problems).toContainEqual({ file: "zkapi-walletd", problem: "missing" });
    expect(bundleProblems(dir, null)).toEqual([{ file: "", problem: "unsupported" }]);
  });

  it("refuses a downloaded bundle whose files do not match, and installs nothing", async () => {
    const work = tmp("download");
    mkdirSync(join(work, "src"));
    writeFileSync(join(work, "src", "zkapi-clientd"), "a different program");
    const archive = join(work, "bundle.tar.gz");
    execFileSync("tar", ["-czf", archive, "-C", join(work, "src"), "."]);
    const env = { ETHPS_HOME: join(work, "home"), [BUNDLE_ENV]: archive };
    const result = await installBundle({ env });
    if (platformKey() === null) return expect(result.ok).toBe(false);
    expect(result).toEqual({ ok: false, text: expect.stringMatching(/does not match the hashes/) });
    expect(() => statSync(join(work, "home", "zkapi", PIN.tag))).toThrow();
  });

  it("asks gh for the release only when gh is logged in", async () => {
    if (platformKey() === null) return;
    const calls: string[][] = [];
    const gh = async (args: string[]) => (calls.push(args), args[0] === "auth" ? { ok: false } : { ok: true });
    const result = await installBundle({ env: { ETHPS_HOME: tmp("home") }, gh });
    expect(result.ok).toBe(false);
    expect(result.text).toMatch(/gh is not logged in|does not know its repository/);
    expect(calls.some((a) => a[0] === "release")).toBe(false);
  });

  it("keeps the access password owner-only and checks it before saving", () => {
    const data = tmp("data");
    expect(passwordSaved(data)).toBe(false);
    expect(passwordProblem("")).toMatch(/Paste/);
    expect(passwordProblem("two\nlines")).toMatch(/one line/);
    expect(() => savePassword("", data)).toThrow();
    savePassword("  shared-secret  ", data);
    expect(passwordSaved(data)).toBe(true);
    if (process.platform !== "win32") expect(statSync(passwordFile(data)).mode & 0o777).toBe(0o600);
  });

  it("leaves the client's QR code rows out of its lines", () => {
    expect(noise("\x1b[38;2;0;0;0;48;2;255;255;255m    █▀▀▀▀▀█ ▄▄ ▀█  \x1b[0m")).toBe(true);
    expect(noise("")).toBe(true);
    expect(noise("Send at least: 0.0030 ETH")).toBe(false);
  });

  it("reports the deposit from the client's own APIs, with its credentials, and never returns them", async () => {
    const data = tmp("status");
    const seen: Record<string, string | undefined>[] = [];
    const companion = await fake({ "/wallet/status": [200, { has_note: true, pending_request: false, note: { current_balance: 2500000 } }] }, seen);
    const port = await fake(
      {
        "/healthz": [200, { status: "ok" }],
        "/admin/funding/address": [200, { address: "0x1414aD8D223Cdb32160daaA357BE823a6f9235E5", chain_id: 11155111, eth_balance: "0", amount: 2935725, phase: "active", message: "ok" }],
      },
      seen,
    );
    mkdirSync(profileDir(data), { recursive: true });
    writeFileSync(join(profileDir(data), "config.json"), JSON.stringify({ api_key: "local-api-key", zkapi: { client_url: `http://127.0.0.1:${companion}`, bridge_token: "bridge-secret" } }));
    writeFileSync(join(profileDir(data), "management-token"), "management-secret\n");
    const status = await clientStatus(port, { data, dir: tmp("nobundle") });
    expect(status).toMatchObject({ running: true, funding: { phase: "active", address: "0x1414aD8D223Cdb32160daaA357BE823a6f9235E5", depositGwei: "2935725" }, wallet: { funded: true, balanceGwei: "2500000" } });
    expect(JSON.stringify(status)).not.toMatch(/secret|local-api-key/);
    expect(seen).toContainEqual({ path: "/admin/funding/address", auth: "Bearer local-api-key", management: "management-secret" });
    expect(seen).toContainEqual({ path: "/wallet/status", auth: "Bearer bridge-secret", management: undefined });
  });

  it("while the deposit waits for ETH, reports the client's own quote of what to send for the deposit and its fee (#508)", async () => {
    const data = tmp("quote");
    const seen: Record<string, string | undefined>[] = [];
    const funding = { address: "0x1414aD8D223Cdb32160daaA357BE823a6f9235E5", chain_id: 11155111, eth_balance: "30000000000000000", amount: 29999546, phase: "waiting_funds", message: "Waiting for the selected ETH principal plus enough ETH for network fees." };
    const quote = { id: "q", kind: "deposit", amount: 29999546, balance_wei: "30000000000000000", required_total_wei: "30000046000000000", recommended_total_wei: "30512345000000000", shortfall_wei: "46000000000", recommended_top_up_wei: "512345000000000" };
    const port = await fake({ "/healthz": [200, { status: "ok" }], "/admin/funding/address": [200, funding], "/admin/funding/quote": [200, quote] }, seen);
    mkdirSync(profileDir(data), { recursive: true });
    writeFileSync(join(profileDir(data), "config.json"), JSON.stringify({ api_key: "k" }));
    writeFileSync(join(profileDir(data), "management-token"), "m");
    // 0.03 ETH arrived for a 0.029999546 ETH deposit: nothing is left for the fee, so more must be sent.
    expect((await clientStatus(port, { data, dir: tmp("nobundle") })).funding).toMatchObject({ phase: "waiting_funds", sendWei: "512345000000000", enough: false });
    expect(seen).toContainEqual({ path: "/admin/funding/quote", auth: "Bearer k", management: "m" });
    // Enough arrived: the client sends the deposit by itself.
    const covered = await fake({ "/healthz": [200, { status: "ok" }], "/admin/funding/address": [200, funding], "/admin/funding/quote": [200, { ...quote, shortfall_wei: "0", recommended_top_up_wei: "0" }] });
    expect((await clientStatus(covered, { data, dir: tmp("nobundle") })).funding).toMatchObject({ sendWei: "0", enough: true });
    // No quote saved yet (null), or one of another kind: unknown, not "nothing to send".
    for (const answer of [null, { ...quote, kind: "withdrawal" }]) {
      const none = await fake({ "/healthz": [200, { status: "ok" }], "/admin/funding/address": [200, funding], "/admin/funding/quote": [200, answer] });
      expect((await clientStatus(none, { data, dir: tmp("nobundle") })).funding).toMatchObject({ sendWei: null, enough: null });
    }
  });

  it("Settings does not wait for a slow funding address: it says loading, then shows the answer, one request at a time", async () => {
    const data = tmp("slow");
    const funding = { address: "0x623141bebdAd5291Bc21C7477d206A231a27665C", chain_id: 11155111, eth_balance: "0", amount: 3105841, phase: "deposit_pending", message: "" };
    // The client reads Sepolia before it answers (12-28 s seen on a Mac): here it answers only when told to.
    let answer: () => void = () => {};
    let asked = 0;
    const server = createServer((req, res) => {
      const send = (json: unknown) => (res.writeHead(200, { "Content-Type": "application/json" }), res.end(JSON.stringify(json)));
      if (req.url === "/healthz") return send({ status: "ok" });
      if (req.url !== "/admin/funding/address") return (res.writeHead(404), res.end());
      asked += 1;
      answer = () => send(funding);
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    mkdirSync(profileDir(data), { recursive: true });
    writeFileSync(join(profileDir(data), "config.json"), JSON.stringify({ api_key: "k" }));
    writeFileSync(join(profileDir(data), "management-token"), "m");
    const status = () => clientStatus(port, { data, dir: tmp("nobundle"), keep: true, fundingWaitMs: 50 });

    expect(await status()).toMatchObject({ running: true, funding: null, fundingLoading: true });
    expect(await status()).toMatchObject({ funding: null, fundingLoading: true });
    expect(asked).toBe(1);
    answer();
    await expect.poll(status).toMatchObject({ fundingLoading: false, funding: { address: funding.address, phase: "deposit_pending" } });
    // Once known, the next (slow) refresh is already asked; a status gives the last answer instead of "loading",
    // and starts no second request while that one runs.
    expect(asked).toBe(2);
    expect(await status()).toMatchObject({ fundingLoading: false, funding: { address: funding.address } });
    expect(asked).toBe(2);
    answer();
  });

  it("a command that exits waits for the funding address and asks again each time (no request is left running)", async () => {
    const data = tmp("plain");
    const seen: Record<string, string | undefined>[] = [];
    const funding = { address: "0x623141bebdAd5291Bc21C7477d206A231a27665C", chain_id: 11155111, eth_balance: "0", amount: 1, phase: "deposit_pending", message: "" };
    const port = await fake({ "/healthz": [200, { status: "ok" }], "/admin/funding/address": [200, funding] }, seen);
    mkdirSync(profileDir(data), { recursive: true });
    writeFileSync(join(profileDir(data), "config.json"), JSON.stringify({ api_key: "k" }));
    writeFileSync(join(profileDir(data), "management-token"), "m");
    for (let i = 0; i < 2; i += 1) expect(await clientStatus(port, { data, dir: tmp("nobundle") })).toMatchObject({ fundingLoading: false, funding: { address: funding.address } });
    expect(seen.filter((s) => s.path === "/admin/funding/address")).toHaveLength(2);
  });

  it("asks for no deposit quote once the deposit is sent or open", async () => {
    const data = tmp("noquote");
    const seen: Record<string, string | undefined>[] = [];
    const port = await fake({ "/healthz": [200, { status: "ok" }], "/admin/funding/address": [200, { address: "0x1414aD8D223Cdb32160daaA357BE823a6f9235E5", chain_id: 11155111, eth_balance: "0", amount: 1, phase: "deposit_pending", message: "" }] }, seen);
    mkdirSync(profileDir(data), { recursive: true });
    writeFileSync(join(profileDir(data), "config.json"), JSON.stringify({ api_key: "k" }));
    writeFileSync(join(profileDir(data), "management-token"), "m");
    expect((await clientStatus(port, { data, dir: tmp("nobundle") })).funding).toMatchObject({ phase: "deposit_pending", sendWei: null, enough: null });
    expect(seen.map((s) => s.path)).not.toContain("/admin/funding/quote");
  });

  it("reports a client that does not answer as not running, without asking anything else", async () => {
    const status = await clientStatus(1, { data: tmp("down"), dir: tmp("nobundle") });
    expect(status).toMatchObject({ running: false, funding: null, wallet: null });
  });

  it("runs before the chat server, and only once it is ready", () => {
    const profile = { version: 1, uses: ["chat"], network: "sepolia", model: "zkapi", documents: false };
    expect(servicesFor(profile)).toEqual(["chat-server", "web"]);
    expect(servicesFor(profile, { zkapiClient: true })).toEqual(["zkapi-client", "chat-server", "web"]);
    expect(servicesFor({ ...profile, model: "ollama" }, { zkapiClient: true })).toEqual(["ollama", "chat-server", "web"]);
  });
});

describe("the zkAPI client's route (#511)", () => {
  it("goes through Tor on this computer, conversation by conversation, and directly otherwise", () => {
    expect(relayUrl("socks5h://127.0.0.1:9050")).toBe("tor://127.0.0.1:9050");
    expect(relayUrl("socks5h://user:pass@localhost:9150")).toBe("tor://localhost:9150");
    expect(relayUrl("socks5h://[::1]:9050")).toBe("tor://[::1]:9050");
    for (const other of ["", undefined, "not a url", "https://proxy.test:8080", "socks5h://10.0.0.2:9050", "socks5://127.0.0.1:9050", "socks5h://127.0.0.1"]) {
      expect(relayUrl(other)).toBe("");
    }
  });
});

describe("withdrawing the zkAPI deposit through the client's API (zkapi-client.mjs)", () => {
  const DEST = "0x2222222222222222222222222222222222222222";

  /** A fake client whose withdrawal moves ready → quoted → withdrawal_pending → complete, and a profile for it. */
  async function fakeClient(state = { phase: "ready" }) {
    const data = tmp("withdraw");
    const seen: { path?: string; body?: unknown }[] = [];
    let phase = state.phase;
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = raw ? JSON.parse(raw) : undefined;
        seen.push({ path: `${req.method} ${req.url}`, body });
        const send = (status: number, json: unknown) => {
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify(json));
        };
        if (req.headers["x-oa-management-token"] !== "m") return send(401, { error: { code: "management_auth_required", message: "no" } });
        const status = () => ({ phase, note_id: 11, private_balance: 29989821, amount: 29989821, destination: phase === "ready" ? undefined : DEST, message: `now ${phase}`, ...(phase === "complete" ? { received_wei: "29000000000000000" } : {}) });
        if (req.url === "/admin/withdrawal" && req.method === "GET") return send(200, status());
        if (req.url === "/admin/withdrawal/quote") {
          phase = "quoted";
          return send(200, { id: "q1", note_id: 11, destination: body.destination, amount: 29989821, expected_fee_wei: "300000000000000", max_total_fee_wei: "1000000000000000", min_net_payout_wei: "28989821000000000", expires_at: 1 });
        }
        if (req.url === "/admin/withdrawal/approve") {
          phase = "withdrawal_pending";
          return send(200, status());
        }
        if (req.url === "/admin/withdrawal" && req.method === "POST") {
          phase = "complete";
          return send(200, status());
        }
        send(404, {});
      });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    mkdirSync(profileDir(data), { recursive: true });
    writeFileSync(join(profileDir(data), "config.json"), JSON.stringify({ api_key: "k" }));
    writeFileSync(join(profileDir(data), "management-token"), "m");
    return { port: (server.address() as AddressInfo).port, data, seen };
  }

  it("quotes the whole deposit for the current note, then follows the approved withdrawal to the end", async () => {
    const { port, data, seen } = await fakeClient();
    const quoted = await quoteWithdrawal(port, DEST, { data });
    expect(quoted).toMatchObject({ ok: true, quote: { id: "q1", noteId: 11, destination: DEST, estimatedFeeWei: "300000000000000", minReceivedWei: "28989821000000000" } });
    expect(seen).toContainEqual({ path: "POST /admin/withdrawal/quote", body: { destination: DEST, note_id: 11 } });
    const states: string[] = [];
    const done = await approveWithdrawal(port, quoted.quote, { data, waitMs: 1, onState: (s: { phase: string }) => states.push(s.phase) });
    expect(done).toMatchObject({ ok: true, state: { phase: "complete", receivedWei: "29000000000000000" } });
    expect(states).toEqual(["withdrawal_pending", "complete"]);
    expect(seen).toContainEqual({ path: "POST /admin/withdrawal/approve", body: { quote_id: "q1" } });
    expect(seen).toContainEqual({ path: "POST /admin/withdrawal", body: { destination: DEST, note_id: 11 } });
  });

  it("refuses a bad address, and a withdrawal already under way, without asking for a quote", async () => {
    expect(await quoteWithdrawal(1, "0x123")).toMatchObject({ ok: false, text: expect.stringMatching(/Ethereum address/) });
    const { port, data, seen } = await fakeClient({ phase: "withdrawal_pending" });
    expect(await quoteWithdrawal(port, DEST, { data })).toMatchObject({ ok: false, text: expect.stringMatching(/already under way/) });
    expect(seen.some((s) => s.path === "POST /admin/withdrawal/quote")).toBe(false);
  });
});
