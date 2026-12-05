import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error -- plain .mjs module
import { COMPONENTS } from "../../../scripts/ethps/components.mjs";
// @ts-expect-error -- plain .mjs module
import { capture, downloadError, proxyConfigured, quoted, systemCaEnv } from "../../../scripts/ethps/system.mjs";

const PATH = process.env.PATH;
afterEach(() => {
  process.env.PATH = PATH;
});

/** A fake `name` first on PATH that prints `line`. */
function fakeTool(name: string, line: string) {
  const dir = mkdtempSync(join(tmpdir(), "ethps-tool-"));
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\necho "${line}"\n`);
  chmodSync(file, 0o755);
  process.env.PATH = `${dir}${delimiter}${PATH}`;
}

describe.skipIf(process.platform === "win32")("tools found on the computer (like Node's version check)", () => {
  it("replaces a uv older than the pinned one, and keeps a current one", () => {
    fakeTool("uv", "uv 0.1.0 (abc 2024-01-01)");
    const old = COMPONENTS.uv.check({});
    expect(old.ok).toBe(false);
    expect(old.detail).toMatch(/0\.1\.0 is older than .*installs its own/);
    fakeTool("uv", "uv 99.0.0 (abc 2030-01-01)");
    expect(COMPONENTS.uv.check({}).ok).toBe(true);
  });

  it("reads anvil's and Ollama's version lines", () => {
    fakeTool("anvil", "anvil Version: 0.2.0-stable");
    expect(COMPONENTS.foundry.check({}).ok).toBe(false);
    fakeTool("ollama", "ollama version is 99.1.0");
    expect(COMPONENTS.ollama.check({}).ok).toBe(true);
  });

  it("reads Ollama's own version when an older Ollama server is running", () => {
    fakeTool("ollama", "ollama version is 0.17.7\nWarning: client version is 99.1.0");
    expect(COMPONENTS.ollama.check({}).ok).toBe(true);
  });
});

describe("networks with a proxy or that inspect HTTPS", () => {
  it("names certificate, name lookup and connection problems", () => {
    const failed = (code: string) => Object.assign(new Error("fetch failed"), { cause: { code } });
    expect(downloadError(failed("SELF_SIGNED_CERT_IN_CHAIN"))).toMatch(/certificate/);
    expect(downloadError(failed("UNABLE_TO_GET_ISSUER_CERT_LOCALLY"))).toMatch(/certificate/);
    expect(downloadError(failed("ENOTFOUND"))).toMatch(/HTTPS_PROXY/);
    expect(downloadError(failed("ECONNREFUSED"))).toMatch(/HTTPS_PROXY/);
    expect(downloadError(new Error("HTTP 404"))).toBe("HTTP 404");
  });

  it("sees a proxy in either case, and retries with the computer's certificates", () => {
    expect(proxyConfigured({ https_proxy: "http://proxy:3128" })).toBe(true);
    expect(proxyConfigured({ HTTPS_PROXY: " " })).toBe(false);
    const env = systemCaEnv({ NODE_OPTIONS: "--max-old-space-size=4096" });
    expect(env.UV_NATIVE_TLS).toBe("1");
    expect(env.NODE_OPTIONS).toBe("--max-old-space-size=4096 --use-system-ca"); // this Node (22.17) has the flag
  });
});

describe("paths with a space on Windows (#342)", () => {
  it("quotes a path for the Windows shell only when it has a space", () => {
    const plugin = String.raw`C:\Users\First Last\AppData\Local\ethps\claude-plugin`;
    expect(quoted(plugin, true)).toBe(`"${plugin}"`);
    expect(quoted(String.raw`C:\Users\first\AppData`, true)).toBe(String.raw`C:\Users\first\AppData`);
    expect(quoted("/home/First Last/.local", false)).toBe("/home/First Last/.local"); // no shell on Linux and macOS
  });

  // run() and capture() go through cmd.exe on Windows, which splits an unquoted path at its space: Claude Code
  // was told "C:\Users\First" and answered "Path does not exist".
  it.runIf(process.platform === "win32")("reaches the program as one argument through cmd.exe", () => {
    const dir = mkdtempSync(join(tmpdir(), "ethps argv "));
    const script = join(dir, "argv.cjs");
    writeFileSync(script, "console.log(JSON.stringify(process.argv.slice(2)))\n");
    const path = String.raw`C:\Users\First Last\AppData\Local\ethps\claude-plugin`;
    const r = capture(quoted(process.execPath), [quoted(script), quoted(path), "plain"]);
    expect(r.ok).toBe(true);
    expect(JSON.parse(r.stdout)).toEqual([path, "plain"]);
  });
});
