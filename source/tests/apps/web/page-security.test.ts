import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, preprocessCSS, resolveConfig, type ConfigEnv, type UserConfig } from "vite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pageFs, SECURITY_HEADERS, sharedPageConfig } from "../../../packages/shared/config/page-server.js";
import webConfig, { SCRIPT_SRC_PLACEHOLDER, scriptSrc } from "../../../apps/web/vite.config";

const html = readFileSync(new URL("../../../apps/web/index.html", import.meta.url), "utf8");

/** The CSP meta tag's content, with the two placeholders still in it. */
function cspOf(page: string): string {
  const match = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(page);
  if (!match?.[1]) throw new Error("The page has no CSP meta tag.");
  return match[1];
}

function configFor(command: ConfigEnv["command"]): UserConfig {
  if (typeof webConfig !== "function") throw new Error("The web app's vite.config.ts no longer exports a config function.");
  return webConfig({ command, mode: "test", isSsrBuild: false, isPreview: false }) as UserConfig;
}

describe("the page's CSP meta tag", () => {
  it("allows only the page's own files and fonts, with script-src filled in by vite.config.ts", () => {
    expect(cspOf(html)).toBe(
      `default-src 'self'; script-src ${SCRIPT_SRC_PLACEHOLDER}; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src %CONNECT_SRC%; object-src 'none'; base-uri 'none'; form-action 'none'`,
    );
  });

  it("has no inline script: the only script tag loads the app's entry file", () => {
    const scripts = html.match(/<script\b[^>]*>/g) ?? [];
    expect(scripts).toEqual(['<script type="module" src="/src/main.tsx">']);
  });
});

describe("PostCSS config", () => {
  // Vite looks for a PostCSS config in the app's folder and every folder above it, and runs the one it finds.
  // The installed copy lives in the user's home folder, where a folder named package.json broke the page.
  it("is inline, so Vite never reads or runs one from the folders above the app (#342)", async () => {
    const outer = mkdtempSync(join(tmpdir(), "ethps-postcss-"));
    mkdirSync(join(outer, "package.json")); // a folder where Vite expects a file
    const app = join(outer, "app");
    mkdirSync(app);
    const file = join(app, "styles.css");
    try {
      const css = configFor("serve").css ?? {};
      expect(css.postcss).toEqual({});
      const inline = await resolveConfig({ root: app, configFile: false, logLevel: "silent", css }, "serve");
      expect((await preprocessCSS("a { color: red }", file, inline)).code).toContain("color: red");
      // Without it, Vite reads the folder above and fails, as the installed page did.
      const searched = await resolveConfig({ root: app, configFile: false, logLevel: "silent" }, "serve");
      await expect(preprocessCSS("a { color: red }", file, searched)).rejects.toThrow(/EISDIR/);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });
});

describe("script-src", () => {
  it("is only the page's own files in a build", () => {
    expect(scriptSrc(null)).toBe("'self'");
    expect(configFor("build").html?.cspNonce).toBeUndefined();
  });

  it("adds a fresh nonce on each dev server start, the one Vite stamps on its scripts", () => {
    const first = configFor("serve").html?.cspNonce;
    const second = configFor("serve").html?.cspNonce;
    expect(first).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(second).not.toBe(first);
    expect(scriptSrc(first ?? null)).toBe(`'self' 'nonce-${first}'`);
  });

  it("allows compiling WebAssembly (never eval) only when the light client runs", () => {
    expect(scriptSrc(null, true)).toBe("'self' 'wasm-unsafe-eval'");
    expect(scriptSrc("n", true)).toBe("'self' 'wasm-unsafe-eval' 'nonce-n'");
    expect(scriptSrc(null, true)).not.toMatch(/'unsafe-eval'/);
  });
});

describe("the dev server and preview", () => {
  it("send the shared security headers (no framing)", () => {
    for (const command of ["serve", "build"] as const) {
      const config = configFor(command);
      expect(config.server?.headers).toEqual(SECURITY_HEADERS);
      expect(config.preview?.headers).toEqual(SECURITY_HEADERS);
    }
  });
});

describe("the page's files, which hold its tokens", () => {
  it("are not shared with other origins by the dev server, the preview or the MCP page server (all use this config)", () => {
    for (const command of ["serve", "build"] as const) {
      const config = configFor(command);
      expect(config.server?.cors).toBe(false);
      expect(config.preview?.cors).toBe(false);
    }
  });

  it("cannot be read by a page on another localhost port", async () => {
    const root = mkdtempSync(join(tmpdir(), "ethps-cors-"));
    writeFileSync(join(root, "token.js"), "export const token = 'secret';\n");
    const { server } = sharedPageConfig({});
    // fs: this temporary folder, not the repository's (pageFs); this test is about CORS.
    const vite = await createServer({ configFile: false, root, logLevel: "silent", server: { ...server, fs: { allow: [root] }, host: "127.0.0.1", port: 0 } });
    try {
      await vite.listen();
      const { port } = vite.httpServer?.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/token.js`, { headers: { Origin: "http://localhost:3000" } });
      expect(res.status).toBe(200); // the page itself still loads its files
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    } finally {
      await vite.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the page server's files on disk (#521)", () => {
  /** A clone's layout: the app and its code, and the user data the servers keep in the repository root. */
  function fakeClone(): string {
    const root = mkdtempSync(join(tmpdir(), "ethps-fs-"));
    const files: Record<string, string> = {
      "apps/web/index.html": "<!doctype html><title>page</title>",
      "packages/core/code.js": "export const code = 1;\n",
      "node_modules/lib/index.js": "export const lib = 1;\n",
      "general.db": "SQLite format 3",
      "general.db-wal": "wal",
      "contacts.db": "SQLite format 3",
      "session-keys/31337-0xabc.json": '{"privateKey":"0x00"}',
      "ethps.local.toml": "[model]\n",
      ".ethps-local/run.json": "{}",
      ".ethps-local/turns/t.json": "{}",
      ".anvil/mcp-state.json": "{}",
      ".env": "CHAT_TOKEN=x",
      "notes.txt": "a file in the root that no rule names",
      // A data folder inside an allowed one is still refused by name.
      "packages/agent/session-keys/1-0xabc.json": '{"privateKey":"0x00"}',
      "packages/agent/general.db": "SQLite format 3",
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return root;
  }

  async function statuses(root: string, fs: { allow?: string[]; deny?: string[] } | undefined, paths: readonly string[]) {
    const vite = await createServer({
      configFile: false,
      root: join(root, "apps/web"),
      logLevel: "silent",
      server: { host: "127.0.0.1", port: 0, ...(fs ? { fs } : {}) },
    });
    try {
      await vite.listen();
      const { port } = vite.httpServer?.address() as AddressInfo;
      const out: Record<string, number> = {};
      for (const path of paths) out[path] = (await fetch(`http://127.0.0.1:${port}/@fs${join(root, path)}`)).status;
      return out;
    } finally {
      await vite.close();
    }
  }

  const DATA = [
    "general.db",
    "general.db-wal",
    "contacts.db",
    "session-keys/31337-0xabc.json",
    "ethps.local.toml",
    ".ethps-local/run.json",
    ".ethps-local/turns/t.json",
    ".anvil/mcp-state.json",
    ".env",
    "notes.txt",
    "packages/agent/session-keys/1-0xabc.json",
    "packages/agent/general.db",
  ];
  const CODE = ["packages/core/code.js", "node_modules/lib/index.js"];

  it("serves the page's code, and none of the user's data", async () => {
    const root = fakeClone();
    try {
      const got = await statuses(root, pageFs(root), [...CODE, ...DATA]);
      expect(Object.fromEntries(CODE.map((p) => [p, got[p]]))).toEqual(Object.fromEntries(CODE.map((p) => [p, 200])));
      expect(Object.fromEntries(DATA.map((p) => [p, got[p]]))).toEqual(Object.fromEntries(DATA.map((p) => [p, 403])));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("control: Vite's defaults served the session key and general.db (what #521 found)", async () => {
    const root = fakeClone();
    writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n"); // the workspace root Vite then allows
    try {
      const got = await statuses(root, undefined, ["session-keys/31337-0xabc.json", "general.db", ".env"]);
      expect(got).toEqual({ "session-keys/31337-0xabc.json": 200, "general.db": 200, ".env": 403 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("is what the dev server, the preview and the MCP page server use", () => {
    expect(configFor("serve").server?.fs).toEqual(pageFs());
    expect(pageFs().allow).toEqual(["apps/web", "packages", "node_modules"].map((dir) => fileURLToPath(new URL(`../../../${dir}`, import.meta.url))));
  });
});

describe("HTML from strings", () => {
  it("is inserted only by the Markdown component (the sanitised model reply)", () => {
    const src = fileURLToPath(new URL("../../../apps/web/src", import.meta.url));
    const users = readdirSync(src, { recursive: true, encoding: "utf8" })
      .filter((f) => /\.tsx?$/.test(f) && /dangerouslySetInnerHTML\s*=/.test(readFileSync(join(src, f), "utf8")))
      .map((f) => f.replaceAll("\\", "/"));
    expect(users).toEqual(["components/ui/markdown.tsx"]);
  });
});

describe("the dev server's port (#91)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("is ports.web on 127.0.0.1, and a taken port stops it instead of moving to one the servers refuse", () => {
    expect(configFor("serve").server).toMatchObject({ host: "127.0.0.1", port: 5173, strictPort: true });
    vi.stubEnv("ETHPS_WEB_PORT", "5200");
    expect(configFor("serve").server?.port).toBe(5200);
  });
});
