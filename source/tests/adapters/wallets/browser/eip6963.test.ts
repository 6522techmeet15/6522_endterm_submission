import { describe, expect, it, vi } from "vitest";
import { BrowserWallets, INJECTED_ID, isBrowserWalletId, readAnnouncement } from "../../../../packages/adapters/wallets/browser/eip6963.js";
import { MockEip1193Provider } from "../../../helpers/mock-eip1193.js";

const PNG = "data:image/png;base64,iVBORw0KGgo=";
const info = (rdns: string, name = "Wallet", icon: unknown = PNG) => ({ uuid: "350670db-19fa-4704-a166-e52e178b59d2", rdns, name, icon });

/** A window whose wallets answer the request at once, as extensions do; `late` announces one afterwards. */
function fakeWindow(answers: { info: unknown; provider: unknown }[], ethereum?: unknown) {
  const target = new EventTarget();
  const announce = (detail: unknown) => target.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail }));
  target.addEventListener("eip6963:requestProvider", () => answers.forEach(announce));
  return Object.assign(target, { ethereum, late: announce });
}

describe("readAnnouncement", () => {
  it("reads a wallet's id, name, icon and provider", () => {
    const provider = new MockEip1193Provider();
    expect(readAnnouncement({ info: info("io.metamask", "MetaMask"), provider })).toEqual({ id: "io.metamask", name: "MetaMask", icon: PNG, metaMask: true, provider });
  });

  it("refuses anything without a provider or a reverse-DNS id", () => {
    const provider = new MockEip1193Provider();
    for (const detail of [null, "x", { info: info("io.rabby") }, { info: info("io.rabby"), provider: {} }, { info: info("rabby"), provider }, { info: info("io.<b>"), provider }]) {
      expect(readAnnouncement(detail)).toBeNull();
    }
  });

  it("cleans names and keeps only image data URLs as icons", () => {
    const provider = new MockEip1193Provider();
    const odd = readAnnouncement({ info: info("io.rabby", "  Rabby\u0000‮  Wallet " + "x".repeat(80), "javascript:alert(1)"), provider })!;
    expect(odd.name).toMatch(/^Rabby Wallet x+$/);
    expect(odd.name.length).toBeLessThanOrEqual(40);
    expect(odd.icon).toBeNull();
    expect(readAnnouncement({ info: info("io.rabby", "", "https://evil.example/a.png"), provider })).toMatchObject({ name: "io.rabby", icon: null });
    expect(readAnnouncement({ info: info("io.rabby", "R", "data:text/html,<script>"), provider })?.icon).toBeNull();
  });

  it("knows MetaMask's builds by id, not by the name a wallet gives itself", () => {
    const provider = new MockEip1193Provider();
    expect(readAnnouncement({ info: info("io.metamask.flask"), provider })?.metaMask).toBe(true);
    expect(readAnnouncement({ info: info("io.fake", "MetaMask"), provider })?.metaMask).toBe(false);
  });
});

describe("BrowserWallets", () => {
  it("lists every announced wallet once, in order, and wraps each provider", () => {
    const metamask = { info: info("io.metamask", "MetaMask"), provider: new MockEip1193Provider() };
    const rabby = { info: info("io.rabby", "Rabby Wallet"), provider: new MockEip1193Provider() };
    const impostor = { info: info("io.rabby", "Not Rabby"), provider: new MockEip1193Provider() };
    const wrap = vi.fn((p) => p);
    const wallets = new BrowserWallets(fakeWindow([metamask, rabby, impostor], new MockEip1193Provider()), wrap);
    expect(wallets.list().map((w) => w.name)).toEqual(["MetaMask", "Rabby Wallet"]);
    expect(wallets.get("io.rabby")?.provider).toBe(rabby.provider);
    expect(wrap).toHaveBeenCalledTimes(2);
  });

  it("hears a wallet that loads after the page asked", () => {
    const win = fakeWindow([]);
    const wallets = new BrowserWallets(win);
    const changed = vi.fn();
    wallets.onChange(changed);
    win.late({ info: info("io.rabby", "Rabby Wallet"), provider: new MockEip1193Provider() });
    expect(changed).toHaveBeenCalledOnce();
    expect(wallets.list().map((w) => w.id)).toEqual(["io.rabby"]);
  });

  it("falls back to window.ethereum when no wallet announces itself, and keeps it reachable after", () => {
    const ethereum = Object.assign(new MockEip1193Provider(), { isMetaMask: true });
    const win = fakeWindow([], ethereum);
    const wallets = new BrowserWallets(win);
    expect(wallets.list()).toMatchObject([{ id: INJECTED_ID, name: "MetaMask", metaMask: true }]);
    win.late({ info: info("io.rabby"), provider: new MockEip1193Provider() });
    expect(wallets.list().map((w) => w.id)).toEqual(["io.rabby"]);
    expect(wallets.get(INJECTED_ID)?.provider).toBe(ethereum);
  });

  it("works without events (a page outside a browser) and with no wallet at all", () => {
    expect(new BrowserWallets({}).list()).toEqual([]);
    expect(new BrowserWallets({ ethereum: { request: "no" } }).list()).toEqual([]);
    expect(new BrowserWallets({ ethereum: new MockEip1193Provider() }).list()).toMatchObject([{ name: "Browser wallet", metaMask: false }]);
  });
});

describe("isBrowserWalletId", () => {
  it("accepts reverse-DNS ids and `injected` only", () => {
    expect(isBrowserWalletId("io.metamask")).toBe(true);
    expect(isBrowserWalletId(INJECTED_ID)).toBe(true);
    for (const id of ["", "metamask", "io.metamask/x", "IO.METAMASK", "io..x"]) expect(isBrowserWalletId(id)).toBe(false);
  });
});
