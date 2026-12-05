import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import type { AddressInfo } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openFromPage, windowMode, METAMASK_STORE, pacScript, profileInUse, SIGN_IN_HOSTS, NORMAL_BROWSER_QUESTION, privateWindowUrl, showPage, browserChoice, chromeArgs, chromeProxy, findChrome, findFirefox, firefoxArgs, firefoxPrefs, firefoxProfileDir, FIREFOX_PROFILE_DIR, ISOLATION_HINT, openTorBrowser, reachable } from "../../../scripts/ethps/browser.mjs";

const servers: Server[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function listening(): Promise<number> {
  const server = createServer((s) => s.end());
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as AddressInfo).port;
}

async function closedPort(): Promise<number> {
  const port = await listening();
  await new Promise((r) => servers.pop()!.close(r));
  return port;
}

describe("findChrome", () => {
  it("finds Chrome, else Chromium, on a Mac", () => {
    const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const chromium = "/Applications/Chromium.app/Contents/MacOS/Chromium";
    expect(findChrome({ platform: "darwin", exists: (p: string) => p === chrome || p === chromium })).toBe(chrome);
    expect(findChrome({ platform: "darwin", exists: (p: string) => p === chromium })).toBe(chromium);
    expect(findChrome({ platform: "darwin", exists: () => false })).toBeNull();
  });

  it("looks in Program Files and the user's own folder on Windows", () => {
    const local = join("C:\\Users\\a\\AppData\\Local", "Google", "Chrome", "Application", "chrome.exe");
    expect(findChrome({ platform: "win32", env: { PROGRAMFILES: "C:\\Program Files", LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local" }, exists: (p: string) => p === local })).toBe(local);
  });

  it("uses the first browser on PATH on Linux", () => {
    expect(findChrome({ platform: "linux", whichFn: (n: string) => (n === "chromium" ? "/usr/bin/chromium" : null) })).toBe("/usr/bin/chromium");
    expect(findChrome({ platform: "linux", whichFn: () => null })).toBeNull();
  });
});

describe("chromeProxy", () => {
  it("turns socks5h (Tor) into Chrome's socks5, which sends names to the proxy to look up", () => {
    expect(chromeProxy("socks5h://127.0.0.1:9050")).toEqual({ scheme: "socks5h", server: "socks5://127.0.0.1:9050", host: "127.0.0.1", port: 9050 });
    expect(chromeProxy(" http://proxy.example:3128 ")).toEqual({ scheme: "http", server: "http://proxy.example:3128", host: "proxy.example", port: 3128 });
    expect(chromeProxy("socks5h://[::1]:9050")).toEqual({ scheme: "socks5h", server: "socks5://[::1]:9050", host: "::1", port: 9050 });
  });

  it.each([
    ["", /not set/],
    ["socks5://127.0.0.1:9050", /socks5h:\/\//],
    ["ftp://127.0.0.1:21", /must start with socks5h/],
    ["socks5h://127.0.0.1", /port/],
    ["not a url", /not a valid address/],
  ])("refuses %j with what to fix", (value, message) => {
    expect(() => chromeProxy(value)).toThrow(message);
  });

  it("refuses a proxy with a password, without repeating it", () => {
    let text = "";
    try {
      chromeProxy("socks5h://user:hunter2@127.0.0.1:9050");
    } catch (e) {
      text = (e as Error).message;
    }
    expect(text).toMatch(/user name and password/);
    expect(text).not.toContain("hunter2");
  });
});

describe("chromeArgs", () => {
  it("keeps every request on the proxy: its own profile, no local lookups, no WebRTC or QUIC around it", () => {
    const args = chromeArgs({ proxyServer: "socks5://127.0.0.1:9050", profileDir: "/tmp/p", url: "http://localhost:5173" });
    expect(args).toEqual(expect.arrayContaining([
      "--user-data-dir=/tmp/p",
      "--proxy-server=socks5://127.0.0.1:9050",
      "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE 127.0.0.1",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--disable-quic",
    ]));
    expect(args.at(-1)).toBe("http://localhost:5173");
    expect(args.some((a) => /proxy-bypass|no-proxy-server|proxy-auto-detect/.test(a))).toBe(false);
  });
});

describe("Firefox", () => {
  it("is found in the usual places", () => {
    expect(findFirefox({ platform: "darwin", exists: (p: string) => p.includes("Firefox.app") })).toBe("/Applications/Firefox.app/Contents/MacOS/firefox");
    expect(findFirefox({ platform: "win32", env: { PROGRAMFILES: "P" }, exists: () => true })).toBe(join("P", "Mozilla Firefox", "firefox.exe"));
    expect(findFirefox({ platform: "linux", whichFn: (n: string) => (n === "firefox-esr" ? "/usr/bin/firefox-esr" : null) })).toBe("/usr/bin/firefox-esr");
  });

  it("never connects around the proxy: no direct failover, names looked up by Tor, no DoH, WebRTC or QUIC", () => {
    const prefs = firefoxPrefs({ scheme: "socks5h", host: "127.0.0.1", port: 9050 });
    for (const line of [
      'user_pref("network.proxy.type", 1);',
      'user_pref("network.proxy.socks", "127.0.0.1");',
      'user_pref("network.proxy.socks_port", 9050);',
      'user_pref("network.proxy.socks_remote_dns", true);',
      'user_pref("network.proxy.failover_direct", false);',
      'user_pref("network.trr.mode", 5);',
      'user_pref("network.http.http3.enable", false);',
      'user_pref("media.peerconnection.ice.proxy_only", true);',
    ]) expect(prefs).toContain(line);
    expect(firefoxPrefs({ scheme: "http", host: "proxy.example", port: 3128 })).toContain('user_pref("network.proxy.ssl", "proxy.example");');
  });

  it("gets a profile a snap Firefox can open (no hidden folders)", () => {
    expect(firefoxProfileDir("/snap/bin/firefox", "/home/u")).toBe(join("/home/u", "snap", "firefox", "common", "ethps-tor-browser"));
    expect(firefoxProfileDir("/usr/bin/firefox", "/home/u")).toBe(FIREFOX_PROFILE_DIR);
  });

  it("is picked with --firefox, Chrome with --chrome", () => {
    expect(browserChoice({ firefox: true })).toBe("firefox");
    expect(browserChoice({ chrome: true })).toBe("chrome");
    expect(browserChoice({})).toBeNull();
  });
});

describe("--setup: the window for setting MetaMask up", () => {
  const TOR = { scheme: "socks5h", host: "127.0.0.1", port: 9052 };
  // The PAC script, run as the browsers run it.
  const route = (pac: string, host: string) => new Function(`${pac}; return FindProxyForURL("https://" + arguments[0] + "/", arguments[0]);`)(host) as string;

  it("reaches only the sign-in hosts and the local page directly; everything else through Tor, never falling back", () => {
    const pac = pacScript(TOR);
    for (const host of ["accounts.google.com", "appleid.apple.com", "localhost", "127.0.0.1"]) expect(route(pac, host)).toBe("DIRECT");
    for (const host of ["sepolia.infura.io", "mainnet.infura.io", "chromewebstore.google.com", "auth-service.api.cx.metamask.io", "evil-accounts.google.com.example", "google.com"]) {
      expect(route(pac, host)).toBe("SOCKS5 127.0.0.1:9052");
    }
    expect(pac).not.toMatch(/;\s*DIRECT/); // no "proxy; DIRECT" fallback
    expect(route(pacScript({ scheme: "http", host: "proxy.example", port: 3128 }), "x.com")).toBe("PROXY proxy.example:3128");
  });

  it("Chrome: the PAC script instead of --proxy-server, and local lookups only for the sign-in hosts", () => {
    const args = chromeArgs({ proxyServer: "socks5://127.0.0.1:9052", profileDir: "/p", url: "u", pac: pacScript(TOR) });
    expect(args.some((a) => a.startsWith("--proxy-server"))).toBe(false);
    const pacArg = args.find((a) => a.startsWith("--proxy-pac-url=data:application/x-ns-proxy-autoconfig;base64,"))!;
    expect(Buffer.from(pacArg.split(",")[1]!, "base64").toString()).toBe(pacScript(TOR));
    const rules = args.find((a) => a.startsWith("--host-resolver-rules="))!;
    for (const host of SIGN_IN_HOSTS) expect(rules).toContain(`EXCLUDE ${host}`);
    expect(rules).not.toContain("EXCLUDE sepolia.infura.io");
    // MetaMask's Google/Apple sign-in needs the Web3Auth nodes, which refuse Tor exits; its auth server answers over Tor.
    for (const n of [1, 2, 3, 4, 5]) expect(rules).toContain(`EXCLUDE node-${n}.node.web3auth.io`);
    expect(rules).not.toContain("auth-service.api.cx.metamask.io");
    expect(chromeArgs({ proxyServer: "socks5://127.0.0.1:9052", profileDir: "/p", url: "u" }).join(" ")).not.toContain("accounts.google.com");
  });

  it("Firefox: proxy type 2 with the PAC file in setup, type 1 otherwise", () => {
    expect(firefoxPrefs(TOR, { pacUrl: "file:///p/ethps-setup.pac" })).toContain('user_pref("network.proxy.type", 2);');
    expect(firefoxPrefs(TOR, { pacUrl: "file:///p/ethps-setup.pac" })).toContain('user_pref("network.proxy.autoconfig_url", "file:///p/ethps-setup.pac");');
    expect(firefoxPrefs(TOR)).toContain('user_pref("network.proxy.type", 1);');
    expect(firefoxPrefs(TOR)).not.toContain("autoconfig_url");
  });

  function open(over: Record<string, unknown>, browser: "chrome" | "firefox" | null = null, setup = true) {
    const launch = vi.fn();
    const log = vi.fn();
    const error = vi.fn();
    const env = { LLM_PROXY_URL: "socks5h://127.0.0.1:9050", BROWSER_PROXY_URL: "socks5h://127.0.0.1:9052" };
    const deps = { env, findChrome: () => "/bin/chrome", findFirefox: () => "/bin/firefox", reachable: async () => true, webPort: 5173, launch, ...over };
    return { result: openTorBrowser({ browser, setup, log, error, deps }), launch, log, error };
  }

  it("opens MetaMask's store page and says that only sign-in goes direct", async () => {
    const profileDir = mkdtempSync(join(tmpdir(), "ethps-setup-"));
    dirs.push(profileDir);
    const r = open({ profileDir });
    expect(await r.result).toBe(0);
    expect(r.launch.mock.calls[0]![1].at(-1)).toBe(METAMASK_STORE.chrome);
    expect(r.log.mock.calls.join(" ")).toMatch(/Google or Apple sees your internet address.*MetaMask, its node and everything else go through/);
    const ff = mkdtempSync(join(tmpdir(), "ethps-setup-ff-"));
    dirs.push(ff);
    const f = open({ profileDir: ff }, "firefox");
    expect(await f.result).toBe(0);
    expect(f.launch.mock.calls[0]![1].at(-1)).toBe(METAMASK_STORE.firefox);
    expect(readFileSync(join(ff, "user.js"), "utf8")).toContain("ethps-setup.pac");
    expect(readFileSync(join(ff, "ethps-setup.pac"), "utf8")).toBe(pacScript(TOR));
  });

  it("refuses to switch modes while the window is still open, which would keep the first mode's settings", async () => {
    const profileDir = mkdtempSync(join(tmpdir(), "ethps-mode-"));
    dirs.push(profileDir);
    expect(await open({ profileDir }).result).toBe(0); // setup
    expect(profileInUse(profileDir)).toBe(false);
    symlinkSync(`${hostname()}-${process.pid}`, join(profileDir, "SingletonLock")); // Chrome is running (a dangling link to "host-pid", as Chrome makes it)
    expect(profileInUse(profileDir)).toBe(true);
    const tor = open({ profileDir }, null, false);
    expect(await tor.result).toBe(1);
    expect(tor.launch).not.toHaveBeenCalled();
    expect(tor.error.mock.calls[0]![0]).toMatch(/setup window.*still open.*Close that window/);
    expect(await open({ profileDir }).result).toBe(0); // the same mode again is fine: the running window gets a new tab
    rmSync(join(profileDir, "SingletonLock"));
    expect(await open({ profileDir }, null, false).result).toBe(0); // closed: back to everything through Tor
  });
});

describe("openFromPage: the page's buttons, without a terminal", () => {
  const env = { LLM_PROXY_URL: "socks5h://127.0.0.1:9050", BROWSER_PROXY_URL: "socks5h://127.0.0.1:9052" };
  const PAGE = "http://localhost:5173/";

  /** A profile whose "browser" runs while `running` is true, as a lock link to this process. */
  function world() {
    const profileDir = mkdtempSync(join(tmpdir(), "ethps-page-"));
    dirs.push(profileDir);
    const lock = join(profileDir, "SingletonLock");
    const run = (on: boolean) => (on ? symlinkSync(`${hostname()}-${process.pid}`, lock) : rmSync(lock));
    const launches: string[][] = [];
    const steps: string[] = [];
    const deps = { env, findChrome: () => "/bin/chrome", findFirefox: () => null, reachable: async () => true, profileDir, launch: (_: string, args: string[]) => launches.push(args) };
    return { profileDir, run, launches, steps, deps, report: (t: string) => steps.push(t) };
  }

  it("opens the private window at once when nothing runs", async () => {
    const w = world();
    const done = await openFromPage({ page: PAGE, deps: w.deps, report: w.report, pause: async () => {} });
    expect(done).toMatchObject({ ok: true });
    expect(w.launches[0]!.at(-1)).toBe("http://localhost:5173/?private_window=1");
  });

  it("clicked inside the private window: waits for it to close, opens setup, then the private window again when setup closes", async () => {
    const w = world();
    expect(await openFromPage({ page: PAGE, deps: w.deps, pause: async () => {} })).toMatchObject({ ok: true });
    w.run(true); // the private window runs
    expect(windowMode(w.profileDir)).toBe("tor");
    let ticks = 0;
    const pause = async () => {
      ticks += 1;
      if (ticks === 3) w.run(false); // the user closes the private window
      if (w.launches.length === 2 && ticks === 5) w.run(true); // the setup window starts
      if (ticks === 9) w.run(false); // ... and is closed when MetaMask is set up
    };
    const done = await openFromPage({ setup: true, page: PAGE, deps: w.deps, report: w.report, pause });
    expect(w.steps[0]).toMatch(/Close the private window/);
    expect(w.steps[1]).toMatch(/setup window is open at MetaMask's page.*close the window/);
    expect(w.launches).toHaveLength(3);
    expect(w.launches[1]!.some((a) => a.startsWith("--proxy-pac-url="))).toBe(true);
    expect(w.launches[2]!.some((a) => a.startsWith("--proxy-server="))).toBe(true);
    expect(w.launches[2]!.at(-1)).toBe("http://localhost:5173/?private_window=1");
    expect(done).toEqual({ ok: true, text: expect.stringMatching(/MetaMask is set up.*private window/) });
  });

  it("gives up without opening anything when the other window is never closed", async () => {
    const w = world();
    await openFromPage({ setup: true, page: PAGE, deps: w.deps, pause: async () => {} }).catch(() => {});
    w.launches.length = 0;
    w.run(true);
    const done = await openFromPage({ page: PAGE, deps: w.deps, pause: async () => {}, limitMs: 5000 });
    expect(done.ok).toBe(false);
    expect(w.launches).toHaveLength(0);
  });

  it("says what is wrong when the proxy is not running", async () => {
    const w = world();
    const done = await openFromPage({ page: PAGE, deps: { ...w.deps, reachable: async () => false }, pause: async () => {} });
    expect(done).toEqual({ ok: false, text: expect.stringMatching(/proxy .* is not running/) });
  });
});

describe("profileInUse: is the profile's browser still running", () => {
  function profile(link: string, name = "SingletonLock") {
    const dir = mkdtempSync(join(tmpdir(), "ethps-lock-"));
    dirs.push(dir);
    symlinkSync(link, join(dir, name));
    return dir;
  }
  const opts = { host: "box", alive: (pid: number) => pid === 42 };

  it("a lock naming a running process is in use; one left by a crashed or killed browser is not", () => {
    expect(profileInUse(profile("box-42"), opts)).toBe(true);
    expect(profileInUse(profile("box-43"), opts)).toBe(false);
    expect(profileInUse(profile("127.0.1.1:+42", "lock"), opts)).toBe(true); // Firefox on Linux
    expect(profileInUse(profile("127.0.1.1:+43", "lock"), opts)).toBe(false);
  });

  it("Windows: a lock file held open by the running browser cannot be deleted; one left behind is deleted", () => {
    const dir = mkdtempSync(join(tmpdir(), "ethps-lock-"));
    dirs.push(dir);
    const held = (name: string) => (path: string) => {
      if (path.endsWith(name)) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      throw Object.assign(new Error("none"), { code: "ENOENT" });
    };
    expect(profileInUse(dir, { platform: "win32", remove: held("lockfile") })).toBe(true); // Chrome
    expect(profileInUse(dir, { platform: "win32", remove: held("parent.lock") })).toBe(true); // Firefox
    writeFileSync(join(dir, "lockfile"), "");
    expect(profileInUse(dir, { platform: "win32" })).toBe(false); // left by a crash: removed
    expect(existsSync(join(dir, "lockfile"))).toBe(false);
  });

  it("macOS: Firefox's .parentlock stays after it exits, so its process is looked for", () => {
    const dir = mkdtempSync(join(tmpdir(), "ethps-lock-"));
    dirs.push(dir);
    expect(profileInUse(dir, { platform: "darwin", processWith: () => true })).toBe(false); // no Firefox lock at all
    writeFileSync(join(dir, ".parentlock"), "");
    expect(profileInUse(dir, { platform: "darwin", processWith: () => true })).toBe(true);
    expect(profileInUse(dir, { platform: "darwin", processWith: () => false })).toBe(false);
    expect(profileInUse(dir, { platform: "linux", processWith: () => true })).toBe(false); // Linux has its lock link
  });

  it("macOS: finds a real process started with --profile <the folder>, and not another folder's", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ethps lock.x-"));
    dirs.push(dir);
    writeFileSync(join(dir, ".parentlock"), "");
    const child = spawn("sh", ["-c", "sleep 20", "sh", "--profile", dir], { stdio: "ignore" });
    try {
      await vi.waitFor(() => expect(profileInUse(dir, { platform: "darwin" })).toBe(true));
      const other = mkdtempSync(join(tmpdir(), "ethps lock.x-"));
      dirs.push(other);
      writeFileSync(join(other, ".parentlock"), "");
      expect(profileInUse(other, { platform: "darwin" })).toBe(false);
      expect(profileInUse(dir.replace(/\.x-/, "Zx-"), { platform: "darwin" })).toBe(false); // a "." is not a wildcard
    } finally {
      child.kill();
    }
  });

  it("stays careful with what it cannot check: another computer's lock, or a link it cannot read", () => {
    expect(profileInUse(profile("other-box-43"), opts)).toBe(true);
    expect(profileInUse(profile("garbage"), opts)).toBe(true);
    const empty = mkdtempSync(join(tmpdir(), "ethps-lock-"));
    dirs.push(empty);
    expect(profileInUse(empty, opts)).toBe(false);
  });
});

describe("showPage: what the ETHPS icon opens", () => {
  const PAGE = "http://localhost:5180/";
  function deps(over: Record<string, unknown> = {}) {
    const opened: string[] = [];
    const asked: string[] = [];
    const said: string[] = [];
    const windows: unknown[] = [];
    const d = {
      env: { LLM_PROXY_URL: "socks5h://127.0.0.1:9050" } as Record<string, string>,
      open: (u: string) => (opened.push(u), true),
      confirm: (text: string) => (asked.push(text), false),
      notify: (t: string) => void said.push(t),
      privateWindow: async (o: unknown) => (windows.push(o), 0),
      ...over,
    };
    return { d, opened, asked, said, windows };
  }

  it("opens the normal browser when no proxy is set up, as before", async () => {
    const t = deps({ env: {} });
    expect(await showPage(PAGE, t.d)).toBe(true);
    expect(t.opened).toEqual([PAGE]);
    expect(t.windows).toEqual([]);
  });

  it("opens the private window on the running page's address when Tor is set up", async () => {
    const t = deps();
    expect(await showPage(PAGE, t.d)).toBe(true);
    expect(t.windows).toEqual([expect.objectContaining({ url: PAGE })]);
    expect(t.opened).toEqual([]);
    expect(t.asked).toEqual([]);
  });

  it("when the private window cannot open, asks with the reason, and opens nothing unless the user says so", async () => {
    const failing = async (o: { error: (m: string) => void }) => (o.error("The proxy is not running."), 1);
    const no = deps({ privateWindow: failing });
    expect(await showPage(PAGE, no.d)).toBe(true);
    expect(no.asked).toEqual([`The proxy is not running.\n\n${NORMAL_BROWSER_QUESTION}`]);
    expect(no.opened).toEqual([]);
    expect(no.said.join(" ")).toMatch(/not opened/);
    const yes = deps({ privateWindow: failing, confirm: () => true });
    expect(await showPage(PAGE, yes.d)).toBe(true);
    expect(yes.opened).toEqual([PAGE]);
  });

  it("marks the page's address, keeping its port", () => {
    expect(privateWindowUrl("http://localhost:5180")).toBe("http://localhost:5180/?private_window=1");
  });
});

describe("reachable", () => {
  it("is true only when something accepts connections", async () => {
    expect(await reachable("127.0.0.1", await listening())).toBe(true);
    expect(await reachable("127.0.0.1", await closedPort(), 500)).toBe(false);
  });
});

describe("openTorBrowser", () => {
  const PAGE = "http://localhost:5173/?private_window=1";

  function run(env: Record<string, string>, over: Record<string, unknown> = {}, browser: "chrome" | "firefox" | null = null) {
    const profileDir = mkdtempSync(join(tmpdir(), "ethps-browser-"));
    dirs.push(profileDir);
    const launch = vi.fn();
    const log = vi.fn();
    const error = vi.fn();
    const deps = { env, findChrome: () => "/bin/chrome", findFirefox: () => "/bin/firefox", reachable: async () => true, webPort: 5173, profileDir, launch, ...over };
    const result = openTorBrowser({ browser, log, error, deps });
    return { result, launch, log, error, profileDir };
  }

  it("opens the app in the proxied profile when the proxy is running", async () => {
    const r = run({ LLM_PROXY_URL: "socks5h://127.0.0.1:9050" });
    expect(await r.result).toBe(0);
    expect(r.launch).toHaveBeenCalledWith("/bin/chrome", chromeArgs({ proxyServer: "socks5://127.0.0.1:9050", profileDir: r.profileDir, url: PAGE }));
    expect(r.log.mock.calls.join(" ")).toMatch(/MetaMask included/);
    expect(r.log.mock.calls.join(" ")).toContain(ISOLATION_HINT); // one shared route: says how to split it
  });

  it("uses BROWSER_PROXY_URL, Tor's port with a circuit per site, when it is set", async () => {
    const checked: number[] = [];
    const r = run({ LLM_PROXY_URL: "socks5h://127.0.0.1:9050", BROWSER_PROXY_URL: "socks5h://127.0.0.1:9052" }, { reachable: async (_h: string, port: number) => (checked.push(port), true) });
    expect(await r.result).toBe(0);
    expect(checked).toEqual([9052]);
    expect(r.launch.mock.calls[0]![1]).toContain("--proxy-server=socks5://127.0.0.1:9052");
    expect(r.log.mock.calls.join(" ")).toMatch(/its own Tor circuit/);
  });

  it("opens Firefox when asked, with a user.js that keeps every request on the proxy", async () => {
    const r = run({ LLM_PROXY_URL: "socks5h://127.0.0.1:9050" }, {}, "firefox");
    expect(await r.result).toBe(0);
    expect(r.launch).toHaveBeenCalledWith("/bin/firefox", firefoxArgs({ profileDir: r.profileDir, url: PAGE }));
    expect(readFileSync(join(r.profileDir, "user.js"), "utf8")).toBe(firefoxPrefs({ scheme: "socks5h", host: "127.0.0.1", port: 9050 }));
  });

  it("refuses an https:// proxy in Firefox, which would reach it unencrypted", async () => {
    const r = run({ LLM_PROXY_URL: "https://proxy.example:443" }, {}, "firefox");
    expect(await r.result).toBe(1);
    expect(r.launch).not.toHaveBeenCalled();
    expect(r.error.mock.calls[0]![0]).toMatch(/https:\/\/ proxy/);
  });

  it("falls back to Firefox when Chrome is missing, and to nothing when the asked-for browser is missing", async () => {
    const firefox = run({ LLM_PROXY_URL: "socks5h://127.0.0.1:9050" }, { findChrome: () => null });
    expect(await firefox.result).toBe(0);
    expect(firefox.launch.mock.calls[0]![0]).toBe("/bin/firefox");
    const chromeOnly = run({ LLM_PROXY_URL: "socks5h://127.0.0.1:9050" }, { findChrome: () => null }, "chrome");
    expect(await chromeOnly.result).toBe(1);
    expect(chromeOnly.launch).not.toHaveBeenCalled();
    expect(chromeOnly.error.mock.calls[0]![0]).toMatch(/Google Chrome or Chromium was not found/);
  });

  it("opens nothing when the proxy is not running: never a window that connects directly", async () => {
    const r = run({ LLM_PROXY_URL: "socks5h://127.0.0.1:9050" }, { reachable: async () => false });
    expect(await r.result).toBe(1);
    expect(r.launch).not.toHaveBeenCalled();
    expect(r.error.mock.calls[0]![0]).toMatch(/not running.*Start the proxy/);
  });

  it("opens nothing when LLM_PROXY_URL is not set, and says how to set it", async () => {
    const r = run({});
    expect(await r.result).toBe(1);
    expect(r.launch).not.toHaveBeenCalled();
    expect(r.error.mock.calls[0]![0]).toMatch(/LLM_PROXY_URL=socks5h:\/\/127\.0\.0\.1:9050/);
  });

  it("says to install a browser when none is found", async () => {
    const r = run({ LLM_PROXY_URL: "socks5h://127.0.0.1:9050" }, { findChrome: () => null, findFirefox: () => null });
    expect(await r.result).toBe(1);
    expect(r.error.mock.calls[0]![0]).toMatch(/Google Chrome, Chromium or Firefox was not found.*Install it/);
  });

  it("checks the real proxy port when not replaced", async () => {
    const port = await closedPort();
    const r = run({ LLM_PROXY_URL: `socks5h://127.0.0.1:${port}` }, { reachable: undefined });
    expect(await r.result).toBe(1);
    expect(r.launch).not.toHaveBeenCalled();
  });
});
