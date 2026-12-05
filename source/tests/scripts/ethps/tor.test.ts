// The Tor guide's checks (#329).
import { createServer, type Server } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { shownProxy, socksAnswers } from "../../../scripts/ethps/start.mjs";
// @ts-expect-error -- plain .mjs module
import { torPorts, torProxy } from "../../../scripts/ethps/tor.mjs";

describe("socksAnswers", () => {
  let server: Server | null = null;
  afterEach(() => void server?.close());
  const listen = (reply: number[] | null) =>
    new Promise<number>((resolve) => {
      server = createServer((s) => s.once("data", () => (reply ? s.write(Buffer.from(reply)) : s.end()))).listen(0, "127.0.0.1", () => resolve((server!.address() as { port: number }).port));
    });

  it("is true for a SOCKS5 proxy that accepts no authentication", async () => {
    expect(await socksAnswers(await listen([5, 0]))).toBe(true);
  });
  it("is false for something else on the port, or nothing", async () => {
    expect(await socksAnswers(await listen([72, 84]))).toBe(false);
    expect(await socksAnswers(await listen(null), { timeoutMs: 500 })).toBe(false);
    expect(await socksAnswers(1, { timeoutMs: 500 })).toBe(false);
  });
});

describe("shownProxy", () => {
  it("never shows a user name or password", () => {
    expect(shownProxy("socks5h://user:secret@127.0.0.1:9050")).toBe("socks5h://127.0.0.1:9050");
    expect(shownProxy("")).toBe("");
    expect(shownProxy("not a url")).toBe("set (not shown)");
  });
});

describe("torPorts (#511)", () => {
  it("lists the usual Tor ports that answer, in order, and the proxy for one", async () => {
    expect(await torPorts(async (port: number) => port === 9150)).toEqual([9150]);
    expect(await torPorts(async () => true)).toEqual([9050, 9150]);
    expect(await torPorts(async () => false)).toEqual([]);
    expect(torProxy(9150)).toBe("socks5h://127.0.0.1:9150");
  });
});
