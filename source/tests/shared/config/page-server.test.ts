import { describe, expect, it } from "vitest";
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IndexHtmlTransformContext } from "vite";
import { CONNECT_SRC_PLACEHOLDER, SECURITY_HEADERS, WALLETCONNECT_ORIGINS, connectSrc, fillPlaceholder, usesLightClient } from "../../../packages/shared/config/page-server.js";
import { loadSettings } from "../../../packages/shared/config/settings.mjs";

describe("clickjacking protection", () => {
  it("the dev and preview servers forbid framing by any site", () => {
    expect(SECURITY_HEADERS["Content-Security-Policy"]).toBe("frame-ancestors 'none'");
    expect(SECURITY_HEADERS["X-Frame-Options"]).toBe("DENY");
  });
});

describe("content security policy", () => {
  it("lets the page reach the chat server, the default document reader, the control server, WalletConnect (the phone wallet), CoW's order book, and data: for the light client's WebAssembly (never a node)", () => {
    expect(connectSrc({})).toBe(
      `'self' http://127.0.0.1:8000 http://127.0.0.1:8001 http://127.0.0.1:8002 ${WALLETCONNECT_ORIGINS.join(" ")} https://api.cow.fi data:`,
    );
  });

  it("adds data: (the WebAssembly) when a network the page offers has a light client, and never the light client's nodes", () => {
    // Sepolia has one, and every page offers it (offeredNetworks), Anvil pages included.
    expect(usesLightClient({})).toBe(true);
    expect(usesLightClient({ VITE_NETWORK: "anvil" })).toBe(true);
    // The page never contacts the light client's nodes: the chat server passes its requests on.
    expect(connectSrc({})).not.toMatch(/lodestar|ethpandaops/);
  });

  it("allows the local CoW order book and node only when ethps.toml runs Anvil, on its ports", () => {
    expect(connectSrc({ VITE_NETWORK: "anvil" })).toContain("http://127.0.0.1:8091");
    expect(connectSrc({ VITE_NETWORK: "anvil", ETHPS_COW_STUB_PORT: "9191" })).toContain("http://127.0.0.1:9191");
    expect(connectSrc({ VITE_NETWORK: "anvil" })).toContain("http://127.0.0.1:8545");
    expect(connectSrc({})).not.toContain("8091");
    expect(connectSrc({})).not.toContain("8545");
  });

  it("allows only a node on this computer: every other node is reached through the chat server's relay, never from the page", () => {
    expect(connectSrc({ VITE_NETWORK: "anvil" })).toContain("http://127.0.0.1:8545");
    expect(connectSrc({ VITE_RPC_URL: "https://rpc.example/key" })).not.toContain("rpc.example");
    expect(connectSrc({})).not.toContain("publicnode");
  });

  it("allows a custom reader address from VITE_READER_URL (origin only)", () => {
    expect(connectSrc({ VITE_READER_URL: "https://reader.example:9000/api" })).toContain("http://127.0.0.1:8000 https://reader.example:9000");
  });

  it("refuses a reader address that is not an http(s) URL", () => {
    expect(() => connectSrc({ VITE_READER_URL: "127.0.0.1:8001" })).toThrow(/VITE_READER_URL/);
  });

  it("adds WalletConnect's servers for a phone-wallet project ID: ethps.toml ships one, so the phone option works without setup", () => {
    expect(loadSettings({ env: {} })["wallet.walletconnect_project_id"]).not.toBe("");
    for (const src of [connectSrc({}), connectSrc({ VITE_WALLETCONNECT_PROJECT_ID: "0123456789abcdef0123456789abcdef" })]) {
      for (const origin of WALLETCONNECT_ORIGINS) expect(src).toContain(origin);
      expect(src).not.toContain("*");
    }
  });

  it("an empty walletconnect_project_id in ethps.local.toml turns the phone option off", () => {
    const root = mkdtempSync(join(tmpdir(), "ethps-wc-"));
    copyFileSync(new URL("../../../ethps.toml", import.meta.url), join(root, "ethps.toml"));
    writeFileSync(join(root, "ethps.local.toml"), '[wallet]\nwalletconnect_project_id = ""\n');
    expect(loadSettings({ env: {}, root, ignoreLocal: false })["wallet.walletconnect_project_id"]).toBe("");
  });

  it("with a phone wallet, still never allows a remote node: its reads go through the chat server's relay", () => {
    const id = "0123456789abcdef0123456789abcdef";
    expect(connectSrc({ VITE_WALLETCONNECT_PROJECT_ID: id, VITE_NETWORK: "anvil" })).toContain("http://127.0.0.1:8545");
    expect(connectSrc({ VITE_WALLETCONNECT_PROJECT_ID: id, VITE_RPC_URL: "https://rpc.example/key" })).not.toContain("rpc.example");
  });

  it("the wallet page's index.html keeps the placeholder the build fills in", () => {
    const html = readFileSync(new URL("../../../apps/web/index.html", import.meta.url), "utf8");
    expect(html).toContain(`connect-src ${CONNECT_SRC_PLACEHOLDER};`);
  });
});

describe("fillPlaceholder", () => {
  const fill = (html: string, filename: string) => {
    const hook = fillPlaceholder("t", "%X%", () => "'self'").transformIndexHtml as (h: string, c: IndexHtmlTransformContext) => string;
    return hook(html, { filename, path: "/" } as IndexHtmlTransformContext);
  };

  it("fills the placeholder", () => {
    expect(fill("script-src %X%;", "/app/index.html")).toBe("script-src 'self';");
  });

  it("refuses index.html without it, but leaves other pages (the preauth lab) as they are", () => {
    expect(() => fill("<p>no csp</p>", "/app/index.html")).toThrow(/%X%/);
    expect(fill("<p>no csp</p>", "/app/preauth-lab.html")).toBe("<p>no csp</p>");
  });
});
