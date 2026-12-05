// An install that loses the internet halfway (#324): retries, cancel, stalled programs and downloads.
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cancelInstall, installMissing } from "../../../scripts/ethps/components.mjs";
import { downloadFile, run, setOutputSink } from "../../../scripts/ethps/system.mjs";

vi.spyOn(console, "log").mockImplementation(() => {});

type Status = { ok: boolean };
const step = (id: string, install: (ctx: Record<string, unknown>) => Promise<boolean>, extra: Record<string, unknown> = {}) => {
  let ok = false;
  return {
    id,
    status: { ok: false } as Status,
    c: { label: id, manual: `fix ${id}.`, check: async () => ({ ok }), install: async (ctx: Record<string, unknown>) => (ok = await install(ctx)), ...extra },
  };
};

describe("installMissing: steps that download are tried again", () => {
  it("tries a downloading step again until it works", async () => {
    let tries = 0;
    const states: string[] = [];
    const rows = [step("js-deps", async () => ++tries === 2, { network: true })];
    expect(await installMissing(rows, { profile: {}, retryWaitMs: 1 }, (_id: string, s: string) => states.push(s))).toBe(true);
    expect(tries).toBe(2);
    expect(states).toEqual(["running", "running", "done"]);
  });

  it("gives up after three tries and says to check the internet", async () => {
    let tries = 0;
    const fixes: string[] = [];
    const rows = [step("js-deps", async () => (tries++, false), { network: true })];
    expect(await installMissing(rows, { profile: {}, retryWaitMs: 1 }, (_id: string, s: string, text: string) => s === "failed" && fixes.push(text))).toBe(false);
    expect(tries).toBe(3);
    expect(fixes[0]).toMatch(/^Check your internet connection\. .* fix js-deps\./);
  });

  it("tries a step once when it does not download, or cannot install here", async () => {
    let local = 0;
    let gaveUp = 0;
    expect(await installMissing([step("settings", async () => (local++, false))], { profile: {}, retryWaitMs: 1 })).toBe(false);
    expect(await installMissing([step("ollama", async (ctx) => (gaveUp++, (ctx.giveUp = true), false), { network: true })], { profile: {}, retryWaitMs: 1 })).toBe(false);
    expect([local, gaveUp]).toEqual([1, 1]);
  });
});

describe("installMissing: cancel", () => {
  it("stops the running step and starts none after it", async () => {
    const cancel = {};
    const started: string[] = [];
    const states: string[] = [];
    const rows = [
      step("a", async () => (started.push("a"), cancelInstall(cancel), true)),
      step("b", async () => (started.push("b"), true)),
    ];
    expect(await installMissing(rows, { profile: {}, cancel, retryWaitMs: 1 }, (id: string, s: string) => states.push(`${id}=${s}`))).toBe(false);
    expect(started).toEqual(["a"]);
    expect(states).toEqual(["a=running", "a=cancelled"]);
  });
});

describe.skipIf(process.platform === "win32")("run: output and stalls", () => {
  afterEach(() => setOutputSink(null));

  it("sends each output line (also \\r progress redraws) to the sink", async () => {
    const lines: string[] = [];
    setOutputSink((l: string) => lines.push(l));
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    expect(await run("sh", ["-c", "printf '10%%\\r50%%\\rdone\\n'; echo oops >&2"], { shell: false })).toBe(0);
    out.mockRestore();
    expect(lines).toContain("50%");
    expect(lines).toContain("done");
    expect(lines).toContain("oops");
  });

  it("stops a program that prints nothing for idleMs", async () => {
    const started = Date.now();
    expect(await run("sh", ["-c", "sleep 10"], { shell: false, idleMs: 300 })).toBe(124);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe("downloadFile", () => {
  let server: Server | null = null;
  afterEach(() => void server?.close());
  const serve = (handler: Parameters<typeof createServer>[1]) =>
    new Promise<string>((resolve) => {
      server = createServer(handler).listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server!.address() as { port: number }).port}/x`));
    });

  it("tries again after a stalled try and writes only a whole file", async () => {
    let hits = 0;
    const url = await serve((_req, res) => {
      hits++;
      res.writeHead(200);
      if (hits === 1) return void res.write("half"); // never ends: a stalled connection
      res.end("whole file");
    });
    const dest = join(mkdtempSync(join(tmpdir(), "ethps-dl-")), "f");
    expect(await downloadFile(url, dest, { stallMs: 300, waitMs: 1 })).toBe(true);
    expect(readFileSync(dest, "utf8")).toBe("whole file");
    expect(hits).toBe(2);
  });

  it("leaves nothing behind when every try fails", async () => {
    const url = await serve((_req, res) => void res.writeHead(500).end());
    const dest = join(mkdtempSync(join(tmpdir(), "ethps-dl-")), "f");
    expect(await downloadFile(url, dest, { tries: 2, stallMs: 300, waitMs: 1 })).toBe(false);
    expect(existsSync(dest) || existsSync(`${dest}.part`)).toBe(false);
  });
});

describe("localModelOnDisk", () => {
  it("reads Ollama's manifest files, so it works while Ollama is stopped", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { localModelOnDisk } = await import("../../../scripts/ethps/components.mjs");
    const dir = mkdtempSync(join(tmpdir(), "ethps-models-"));
    mkdirSync(join(dir, "manifests", "registry.ollama.ai", "library", "qwen3"), { recursive: true });
    writeFileSync(join(dir, "manifests", "registry.ollama.ai", "library", "qwen3", "8b"), "{}");
    expect(localModelOnDisk("qwen3:8b", dir)).toBe(true);
    expect(localModelOnDisk("qwen3:14b", dir)).toBe(false);
    expect(localModelOnDisk("llama3", dir)).toBe(false);
  });
});
