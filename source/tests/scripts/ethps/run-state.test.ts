import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearState,
  formatEvent,
  LOG_MAX_BYTES,
  logEvent,
  processAlive,
  readState,
  recentEvents,
  supervisorAlive,
  writeState,
} from "../../../scripts/ethps/run-state.mjs";
import { createSupervisor, tailBuffer } from "../../../scripts/ethps/start.mjs";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ethps-run-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** What a service might print: none of it may ever reach a file (synthetic values). */
const SECRET_LINES = [
  "proposal: send 1.5 ETH to 0x1111111111111111111111111111111111111111",
  "chat: pay priya 200 for rent",
  "tx 0xabababababababababababababababababababababababababababababababab confirmed",
];

describe("ethps.log: start and stop events only (#161)", () => {
  const now = new Date("2026-11-23T10:00:00.000Z");

  it("writes known events with known fields", () => {
    expect(formatEvent("starting", { service: "chat-server", port: 8000, pid: 4242 }, now)).toBe(
      "2026-11-23T10:00:00.000Z starting service=chat-server port=8000 pid=4242",
    );
    expect(formatEvent("exited", { service: "web", code: 1, signal: "SIGTERM" }, now)).toBe("2026-11-23T10:00:00.000Z exited service=web code=1 signal=SIGTERM");
  });

  it("drops unknown events, unknown fields and free text, so nothing a service prints can get in", () => {
    expect(formatEvent("chat", {}, now)).toBeNull();
    // #353: a failed change or control server says which, with the error's code only.
    expect(formatEvent("change-failed", { change: "restart", error: "TypeError" }, now)).toBe("2026-11-23T10:00:00.000Z change-failed change=restart error=TypeError");
    expect(formatEvent("control-failed", { port: 8002, error: "EADDRINUSE" }, now)).toBe("2026-11-23T10:00:00.000Z control-failed port=8002 error=EADDRINUSE");
    expect(formatEvent("control-failed", { error: "listen EADDRINUSE: 127.0.0.1" }, now)).toBe("2026-11-23T10:00:00.000Z control-failed");
    expect(formatEvent("starting", { service: SECRET_LINES[0], port: 8000, message: SECRET_LINES[1] } as never, now)).toBe(
      "2026-11-23T10:00:00.000Z starting port=8000",
    );
    expect(formatEvent("exited", { code: "0xabab" as never, signal: "pay 5 ETH" }, now)).toBe("2026-11-23T10:00:00.000Z exited");
  });

  it("keeps one old file once the log is full", () => {
    const log = join(tempDir(), "ethps.log");
    writeFileSync(log, "x".repeat(LOG_MAX_BYTES));
    logEvent("start", { mode: "background" }, log);
    expect(readFileSync(`${log}.1`, "utf8")).toHaveLength(LOG_MAX_BYTES);
    expect(recentEvents(5, log)).toEqual([expect.stringMatching(/ start mode=background$/)]);
  });
});

describe("run.json: the running instance (#161)", () => {
  const state = { supervisor: { pid: 1234, mode: "background", startedAt: "2026-11-23T10:00:00.000Z" }, url: "http://localhost:5173", services: {} };

  it("round-trips, and ignores files it can't trust", () => {
    const path = join(tempDir(), "run.json");
    expect(readState(path)).toBeNull();
    writeState(state, path);
    expect(readState(path)).toMatchObject(state);
    writeFileSync(path, '{"version":1,"supervisor":{"pid":"1234"}}');
    expect(readState(path)).toBeNull();
    writeFileSync(path, "not json");
    expect(readState(path)).toBeNull();
  });

  it("is removed only by the instance that wrote it", () => {
    const path = join(tempDir(), "run.json");
    writeState(state, path);
    clearState(9999, path);
    expect(readState(path)).not.toBeNull();
    clearState(1234, path);
    expect(readState(path)).toBeNull();
  });

  it("a PID is the supervisor only while alive and running this command", () => {
    const self = { ...state, supervisor: { ...state.supervisor, pid: process.pid } };
    expect(processAlive(process.pid)).toBe(true);
    expect(supervisorAlive(self, () => "node /x/scripts/ethps/cli.mjs start --supervisor")).toBe(true);
    expect(supervisorAlive(self, () => "C:\\x\\scripts\\ethps\\cli.mjs start")).toBe(true);
    expect(supervisorAlive(self, () => "/usr/bin/some-other-program")).toBe(false); // a reused PID is never signalled
    expect(supervisorAlive(self, () => null)).toBe(true); // command line unreadable: trust the PID
    expect(supervisorAlive({ ...state, supervisor: { ...state.supervisor, pid: 2 ** 22 + 7 } }, () => null)).toBe(false);
  });
});

/** A port nothing listens on yet. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  await new Promise((r) => server.close(r));
  return port;
}

/** A fake service: prints SECRET_LINES, then answers /health on PORT. `exitCode` makes it quit at once instead. */
function fakeDef(opts: { exitCode?: number; neverReady?: boolean } = {}) {
  const code = opts.exitCode !== undefined
    ? `console.log(${JSON.stringify(SECRET_LINES[0])}); process.exit(${opts.exitCode});`
    : `for (const l of ${JSON.stringify(SECRET_LINES)}) { console.log(l); console.error(l); }
       ${opts.neverReady ? "setInterval(() => {}, 1000);" : `require("node:http").createServer((q, s) => s.end('{"status":"ok"}')).listen(Number(process.env.PORT), "127.0.0.1");`}`;
  return {
    label: "fake",
    name: "fake service",
    port: "fake",
    needs: [],
    cmd: [process.execPath, "-e", code],
    env: (port: number) => ({ PORT: String(port) }),
    isOurs: async (port: number) => {
      try {
        return (await fetch(`http://127.0.0.1:${port}/health`)).ok;
      } catch {
        return false;
      }
    },
  };
}

function harness(defs: Record<string, ReturnType<typeof fakeDef>>) {
  const dir = tempDir();
  const log = join(dir, "ethps.log");
  const tails: Record<string, ReturnType<typeof tailBuffer>> = Object.fromEntries(Object.keys(defs).map((id) => [id, tailBuffer()]));
  const supervisor = createSupervisor({ defs, out: (id: string, line: string) => tails[id].push(line), log: (e: string, f: object) => logEvent(e, f, log) });
  /** Every file the run left in its folder, joined: must hold events only. */
  const onDisk = () => readdirSync(dir).map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
  return { dir, log, tails, supervisor, onDisk };
}

describe.skipIf(process.platform === "win32")("ethps start: the supervisor (#161)", () => {
  it("starts a service, keeps its output in memory, and writes only events to disk", async () => {
    const port = await freePort();
    const h = harness({ api: fakeDef() });
    const result = await h.supervisor.launch(["api"], { api: { port, running: false } }, {});
    expect(result).toEqual({ ok: true });
    await new Promise((r) => setTimeout(r, 200));
    expect(h.tails.api.lines()).toEqual(expect.arrayContaining(SECRET_LINES));
    await h.supervisor.stop();
    const disk = h.onDisk();
    expect(disk).toMatch(/ starting service=api port=\d+ pid=\d+\n.* healthy service=api port=\d+/);
    for (const line of SECRET_LINES) expect(disk).not.toContain(line);
    expect(disk).not.toMatch(/0x[0-9a-f]{8}|ETH|priya/i);
  }, 20_000);

  it("reports a service that exits while starting, with its code", async () => {
    const h = harness({ api: fakeDef({ exitCode: 3 }) });
    const result = await h.supervisor.launch(["api"], { api: { port: await freePort(), running: false } }, {});
    expect(result).toEqual({ ok: false, id: "api", reason: "exited", code: 3 });
    expect(h.onDisk()).toMatch(/ exited service=api port=\d+ code=3/);
    expect(h.onDisk()).not.toContain(SECRET_LINES[0]);
  }, 20_000);

  it("reports a missing program, and a service that never answers", async () => {
    const missing = { ...fakeDef(), cmd: ["ethps-no-such-program-xyz"] };
    const h1 = harness({ api: missing });
    expect(await h1.supervisor.launch(["api"], { api: { port: await freePort(), running: false } }, {})).toEqual({ ok: false, id: "api", reason: "not-found" });

    const h2 = harness({ api: fakeDef({ neverReady: true }) });
    const result = await h2.supervisor.launch(["api"], { api: { port: await freePort(), running: false } }, {}, { timeoutMs: () => 1500 });
    expect(result).toEqual({ ok: false, id: "api", reason: "timeout" });
    await h2.supervisor.stop();
  }, 20_000);

  it("leaves a service that was already running alone, and tells when one stops later", async () => {
    const port = await freePort();
    const h = harness({ api: fakeDef(), other: fakeDef() });
    const exits: unknown[] = [];
    h.supervisor.onExit((e: unknown) => exits.push(e));
    const result = await h.supervisor.launch(["other", "api"], { other: { port: 1, running: true }, api: { port, running: false } }, {});
    expect(result).toEqual({ ok: true });
    expect(h.onDisk()).toMatch(/ reused service=other port=1/);
    // Kill the service from outside: the supervisor hears about it.
    const pid = Number(/ starting service=api port=\d+ pid=(\d+)/.exec(h.onDisk())?.[1]);
    process.kill(-pid, "SIGKILL");
    await new Promise((r) => setTimeout(r, 500));
    expect(exits).toEqual([{ id: "api", code: null, signal: "SIGKILL" }]);
  }, 20_000);
});

describe("tailBuffer", () => {
  it("keeps only the last lines", () => {
    const t = tailBuffer(3);
    for (const l of ["a", "b", "c", "d", "e"]) t.push(l);
    expect(t.lines()).toEqual(["c", "d", "e"]);
  });
});
