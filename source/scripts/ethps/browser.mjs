/* global process, console, URL */
/**
 * `./ethps browser`: opens the app in a separate Chrome or Firefox profile whose traffic all goes through
 * the user's proxy (BROWSER_PROXY_URL, else LLM_PROXY_URL; Tor: socks5h://127.0.0.1:9050).
 *
 * A web page cannot choose a proxy and neither can MetaMask: it is an extension and connects to its own
 * node (Infura), price and phishing-list services. A browser profile set to a proxy sends every request
 * through it, extensions included, so those services see the proxy's address, not the user's. The page
 * on 127.0.0.1 is reached directly (neither browser proxies loopback).
 *
 * BROWSER_PROXY_URL, when set, is a Tor port of its own with IsolateDestAddr (torrc:
 * `SocksPort 9052 IsolateDestAddr`, next to `SocksPort 9050`, which Tor then no longer opens by itself): every site the window contacts then gets its own Tor circuit, so
 * Infura, CoW and the rest usually see different exits. Without it the window shares LLM_PROXY_URL's
 * plain route (Chrome cannot send SOCKS user names, so the circuits cannot be split from here).
 *
 * The profiles live in the user data folder (MetaMask is installed there once); the user's normal
 * browser is not touched. Nothing is opened when the proxy is not set or not running: never a window
 * that silently connects directly. The page is opened with ?private_window=1, so it can tell this window
 * from a normal one and warn in a normal one.
 *
 * `./ethps browser --setup`: the same profile, once, for setting MetaMask up. Google and Apple refuse sign-in
 * from most Tor exits, and so do the Web3Auth nodes MetaMask's sign-in needs next, so in this window only those
 * hosts (SIGN_IN_HOSTS) are reached directly; MetaMask, its auth server, its node (Infura), the extension stores and everything else still go through Tor, so no service learns the
 * user's address together with their wallet address. A proxy auto-config script (PAC) does the routing. The
 * profile remembers the mode it was opened in, and the other mode is refused while its window is open: a running
 * browser keeps its first settings and would ignore the new ones.
 */
import { Buffer } from "node:buffer";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { PATHS, projectSettings, readEnv } from "./config.mjs";
import { desktopConfirm, desktopNotify, IS_MAC, IS_WINDOWS, openUrl, which } from "./system.mjs";

export const PROFILE_DIR = join(PATHS.data, "tor-browser");
export const FIREFOX_PROFILE_DIR = join(PATHS.data, "tor-browser-firefox");
const PROXY_ENV = "LLM_PROXY_URL";
const BROWSER_PROXY_ENV = "BROWSER_PROXY_URL";
const TOR_EXAMPLE = "socks5h://127.0.0.1:9050";
/** The page reads this to know it runs in the private window (apps/web/src/providers/services.ts). */
export const PRIVATE_WINDOW_PARAM = "private_window";
export const ISOLATION_HINT =
  "Every site in the window shares one Tor route. For a separate exit per site, add both `SocksPort 9050` and " +
  "`SocksPort 9052 IsolateDestAddr` to your torrc (with any SocksPort line there, Tor no longer opens 9050 by itself), " +
  `restart Tor, and set ${BROWSER_PROXY_ENV}=socks5h://127.0.0.1:9052 in .env.`;

/**
 * Reached directly in the setup window only: Google's and Apple's sign-in pages and the files they load, and the
 * Web3Auth nodes that MetaMask's Google/Apple sign-in asks for its key shares after the sign-in page (they refuse
 * most Tor exits with a 403, so sign-in fails without them). Google already knows who signs in to it; the nodes
 * get the sign-in token and a password-derived value, never the wallet address. MetaMask's own auth server
 * (auth-service.api.cx.metamask.io) answers over Tor and stays on it.
 */
export const SIGN_IN_HOSTS = Object.freeze([
  "accounts.google.com", "oauth2.googleapis.com", "apis.google.com", "accounts.youtube.com", "play.google.com",
  "www.google.com", "ssl.gstatic.com", "www.gstatic.com",
  "appleid.apple.com", "idmsa.apple.com", "appleid.cdn-apple.com",
  ...[1, 2, 3, 4, 5].map((n) => `node-${n}.node.web3auth.io`),
]);
/** Where the setup window starts: MetaMask in the browser's own extension store (reached through Tor). */
export const METAMASK_STORE = {
  chrome: "https://chromewebstore.google.com/detail/metamask/nkbihfbeogaeaoehlefnkodbefgpgknn",
  firefox: "https://addons.mozilla.org/firefox/addon/ether-metamask/",
};
const MODE_FILE = "ethps-mode";

export class BrowserError extends Error {}

const currentPlatform = () => (IS_WINDOWS ? "win32" : IS_MAC ? "darwin" : "linux");

/** Chrome or Chromium on this computer, or null. `exists` and `whichFn` are for tests. */
export function findChrome({ platform = currentPlatform(), env = process.env, exists = existsSync, whichFn = which } = {}) {
  if (platform === "darwin") {
    const apps = ["Google Chrome", "Chromium"].map((n) => `/Applications/${n}.app/Contents/MacOS/${n}`);
    return apps.find((p) => exists(p)) ?? null;
  }
  if (platform === "win32") {
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(Boolean);
    return roots.map((r) => join(r, "Google", "Chrome", "Application", "chrome.exe")).find((p) => exists(p)) ?? null;
  }
  for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) {
    const found = whichFn(name);
    if (found) return found;
  }
  return null;
}

/** Firefox on this computer, or null. `exists` and `whichFn` are for tests. */
export function findFirefox({ platform = currentPlatform(), env = process.env, exists = existsSync, whichFn = which } = {}) {
  if (platform === "darwin") {
    const app = "/Applications/Firefox.app/Contents/MacOS/firefox";
    return exists(app) ? app : null;
  }
  if (platform === "win32") {
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"]].filter(Boolean);
    return roots.map((r) => join(r, "Mozilla Firefox", "firefox.exe")).find((p) => exists(p)) ?? null;
  }
  for (const name of ["firefox", "firefox-esr"]) {
    const found = whichFn(name);
    if (found) return found;
  }
  return null;
}

/**
 * The proxy as the browsers take it: { scheme, server, host, port }. `name` is the setting it came from,
 * for the messages. Throws BrowserError with what to fix. The message never repeats the value (it may hold
 * a password).
 */
export function chromeProxy(raw, name = PROXY_ENV) {
  const value = (raw ?? "").trim();
  const fix = `Set ${PROXY_ENV}=${TOR_EXAMPLE} in .env (start Tor first), then run ./ethps browser again.`;
  if (!value) throw new BrowserError(`${name} is not set, so there is no proxy to send the browser's traffic through. ${fix}`);
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new BrowserError(`${name} is not a valid address. ${fix}`);
  }
  const scheme = url.protocol.replace(/:$/, "").toLowerCase();
  if (scheme === "socks5") {
    throw new BrowserError(`${name} starts with socks5://, which lets this computer look up addresses itself. Use socks5h:// instead, then run ./ethps browser again.`);
  }
  if (!["socks5h", "http", "https"].includes(scheme) || !url.hostname) throw new BrowserError(`${name} must start with socks5h://, http:// or https://. ${fix}`);
  if (url.username || url.password) {
    throw new BrowserError(`The browser cannot use a proxy that needs a user name and password, so it was not opened. Use a proxy without one (Tor needs none: ${TOR_EXAMPLE}), or open the app in your normal browser.`);
  }
  const port = url.port ? Number(url.port) : scheme === "https" ? 443 : scheme === "http" ? 80 : 0;
  if (!port) throw new BrowserError(`${name} needs the proxy's port, such as :9050 for Tor. ${fix}`);
  // Chrome's socks5:// sends names to the proxy to look up (what socks5h means elsewhere).
  const host = url.hostname.includes(":") ? `[${url.hostname.replace(/^\[|\]$/g, "")}]` : url.hostname;
  return { scheme, server: `${scheme === "socks5h" ? "socks5" : scheme}://${host}:${port}`, host: url.hostname.replace(/^\[|\]$/g, ""), port };
}

/**
 * Chrome's command line. Every flag here keeps traffic on the proxy:
 * - --proxy-server: every request of this profile, extensions (MetaMask) included;
 * - --host-resolver-rules: nothing is looked up on this computer except the local page's own names;
 * - --force-webrtc-ip-handling-policy: WebRTC cannot reveal the address outside the proxy;
 * - --disable-quic: no UDP connections, which a SOCKS or HTTP proxy cannot carry.
 */
export function chromeArgs({ proxyServer, profileDir = PROFILE_DIR, url, pac = null }) {
  // The setup window: the PAC script routes, and only its direct sign-in hosts may be looked up here.
  const route = pac ? `--proxy-pac-url=data:application/x-ns-proxy-autoconfig;base64,${Buffer.from(pac).toString("base64")}` : `--proxy-server=${proxyServer}`;
  const excluded = ["localhost", "127.0.0.1", ...(pac ? SIGN_IN_HOSTS : [])].map((h) => `EXCLUDE ${h}`).join(" , ");
  return [
    `--user-data-dir=${profileDir}`,
    route,
    `--host-resolver-rules=MAP * ~NOTFOUND , ${excluded}`,
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--disable-quic",
    "--no-first-run",
    "--no-default-browser-check",
    "--new-window",
    url,
  ];
}

/**
 * Firefox's user.js for the profile: read at every start, so a setting changed by hand is put back. Every
 * line keeps traffic on the proxy:
 * - the proxy for every request, extensions (MetaMask) included, and never directly when it fails
 *   (failover_direct);
 * - names looked up by the proxy (socks_remote_dns), DNS over HTTPS off, no DNS or link prefetching;
 * - WebRTC only through the proxy, HTTP/3 (QUIC, UDP) off;
 * - the local page reached directly.
 */
export function firefoxPrefs({ scheme, host, port }, { pacUrl = null } = {}) {
  const quoted = JSON.stringify(host);
  const proxy =
    scheme === "socks5h"
      ? [["network.proxy.socks", quoted], ["network.proxy.socks_port", port], ["network.proxy.socks_version", 5], ["network.proxy.socks_remote_dns", true]]
      : [["network.proxy.http", quoted], ["network.proxy.http_port", port], ["network.proxy.share_proxy_settings", true], ["network.proxy.ssl", quoted], ["network.proxy.ssl_port", port]];
  const prefs = [
    // 2: the setup window's PAC script (it never answers DIRECT except for SIGN_IN_HOSTS); 1: the proxy for all.
    ...(pacUrl ? [["network.proxy.type", 2], ["network.proxy.autoconfig_url", JSON.stringify(pacUrl)]] : [["network.proxy.type", 1]]),
    ...proxy,
    ["network.proxy.no_proxies_on", JSON.stringify("localhost, 127.0.0.1")],
    ["network.proxy.failover_direct", false],
    ["network.trr.mode", 5],
    ["network.dns.disablePrefetch", true],
    ["network.prefetch-next", false],
    ["network.http.http3.enable", false],
    ["media.peerconnection.ice.proxy_only", true],
    ["browser.shell.checkDefaultBrowser", false],
    ["browser.aboutwelcome.enabled", false],
  ];
  return `// Written by ./ethps browser at every start; changes here are overwritten.\n${prefs.map(([k, v]) => `user_pref("${k}", ${v});`).join("\n")}\n`;
}

export function firefoxArgs({ profileDir = FIREFOX_PROFILE_DIR, url }) {
  return ["--profile", profileDir, "--no-remote", "--new-window", url];
}

/**
 * Firefox's profile folder. A snap Firefox (Ubuntu's default) cannot open hidden folders in the home
 * folder, such as the user data folder, so it gets one inside its own snap folder.
 */
export function firefoxProfileDir(firefox, home = homedir()) {
  return firefox.startsWith("/snap/") ? join(home, "snap", "firefox", "common", "ethps-tor-browser") : FIREFOX_PROFILE_DIR;
}

/**
 * The setup window's proxy auto-config script: SIGN_IN_HOSTS and the local page directly, everything else
 * through the proxy only (no "; DIRECT" fallback, so a proxy that fails never means a direct connection).
 */
export function pacScript({ scheme, host, port }, hosts = SIGN_IN_HOSTS) {
  const at = host.includes(":") ? `[${host}]` : host;
  const route = `${scheme === "socks5h" ? "SOCKS5" : scheme === "https" ? "HTTPS" : "PROXY"} ${at}:${port}`;
  return [
    "function FindProxyForURL(url, host) {",
    "  host = host.toLowerCase();",
    '  if (host === "localhost" || host === "127.0.0.1") return "DIRECT";',
    `  var direct = ${JSON.stringify(hosts)};`,
    '  for (var i = 0; i < direct.length; i++) if (host === direct[i]) return "DIRECT";',
    `  return ${JSON.stringify(route)};`,
    "}",
    "",
  ].join("\n");
}

/**
 * Is the profile's browser running?
 * - Linux and macOS, Chrome: a SingletonLock link to "host-pid"; Linux, Firefox: a `lock` link to "address:+pid".
 *   A browser that crashed or was killed leaves its link behind: one naming this computer and a process that no
 *   longer exists is stale, as the browsers themselves treat it.
 * - Windows: Chrome's `lockfile` and Firefox's `parent.lock` are held open while the browser runs, and Windows
 *   refuses to delete an open file. One that can be deleted was left behind, and deleting it is what the browser
 *   would do too.
 * - macOS, Firefox: its `.parentlock` stays after it exits, so its process is looked for instead.
 * `platform`, `host`, `alive`, `remove` and `processWith` are for tests.
 */
export function profileInUse(dir, { platform = currentPlatform(), host = hostname(), alive = processAlive, remove = rmSync, processWith = processUsing } = {}) {
  if (platform === "win32") {
    for (const name of ["lockfile", "parent.lock"]) {
      try {
        remove(join(dir, name));
      } catch (e) {
        if (e?.code !== "ENOENT") return true; // EBUSY or EPERM: open in the running browser
      }
    }
    return false;
  }
  for (const name of ["SingletonLock", "lock"]) {
    let target;
    try {
      target = readlinkSync(join(dir, name));
    } catch {
      continue; // not there (or not a link: not ours to judge)
    }
    const chrome = /^(.+)-(\d+)$/.exec(target);
    const pid = chrome ? Number(chrome[2]) : Number(/:\+(\d+)$/.exec(target)?.[1]);
    if (chrome && chrome[1] !== host) return true; // another computer's browser on a shared folder
    if (!Number.isInteger(pid) || pid <= 0 || alive(pid)) return true;
  }
  return platform === "darwin" && existsSync(join(dir, ".parentlock")) && processWith(dir);
}

/** Is a process running with `dir` in its command line (Firefox started with --profile dir)? */
function processUsing(dir) {
  const r = spawnSync("pgrep", ["-f", "--", `--profile ${dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}( |$)`], { stdio: "ignore" });
  return r.status === 0;
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM"; // exists, owned by someone else
  }
}

/** Refuses to open the profile in `mode` while its window runs in the other mode (it would keep that one). */
function claimMode(dir, mode) {
  const last = windowMode(dir);
  if (last && last !== mode) {
    const other = last === "setup" ? "setup window (./ethps browser --setup)" : "private window";
    throw new BrowserError(`The ${other} is still open, and a running browser keeps its first settings. Close that window, then run ./ethps browser${mode === "setup" ? " --setup" : ""} again.`);
  }
  writeFileSync(join(dir, MODE_FILE), `${mode}\n`);
}

/** The mode the profile's window runs in ("tor" or "setup"), or null when it is not running. */
export function windowMode(dir, opts) {
  if (!dir || !profileInUse(dir, opts)) return null;
  try {
    return readFileSync(join(dir, MODE_FILE), "utf8").trim() === "setup" ? "setup" : "tor";
  } catch {
    return "tor"; // opened before modes were recorded: everything through the proxy
  }
}

/** The private window's profile folder (Chrome, else Firefox), or null when neither browser is installed. */
export function profileFor(deps = {}) {
  try {
    const picked = pickBrowser(null, { chrome: deps.findChrome ?? findChrome, firefox: deps.findFirefox ?? findFirefox });
    return deps.profileDir ?? (picked.kind === "chrome" ? PROFILE_DIR : firefoxProfileDir(picked.path));
  } catch {
    return null;
  }
}

const pauseMs = (ms) => sleep(ms);

async function until(test, limitMs, pause) {
  for (let waited = 0; !test(); waited += 1000) {
    if (waited >= limitMs) return false;
    await pause(1000);
  }
  return true;
}

export const SETUP_STEPS = "Install MetaMask, sign in (Google and Apple sign-in work here), switch it to Sepolia and turn off Smart Transactions.";

/**
 * The page's buttons (Settings > System and the page's MetaMask notes) open the private window or the setup
 * window without a terminal. A window of the other mode must close first (a running browser keeps its first
 * settings, and the button is often clicked inside that very window): this waits for it, then opens. After the
 * setup window closes, the private window opens at `page` again. `report` gets the text of each step while it
 * waits; the answer is the last step. `deps` and `pause` replace the browser, the proxy check and the clock in tests.
 */
export async function openFromPage({ setup = false, page, report = () => {}, deps = {}, pause = pauseMs, limitMs = 30 * 60_000, setupLimitMs = 3 * 60 * 60_000 } = {}) {
  const dir = profileFor(deps);
  const want = setup ? "setup" : "tor";
  const otherOpen = () => [want === "setup" ? "tor" : "setup"].includes(windowMode(dir));
  if (otherOpen()) {
    report(setup ? "Close the private window (the whole browser window ETHPS runs in). The setup window opens as soon as it is closed." : "Close the setup window. The private window opens as soon as it is closed.");
    if (!(await until(() => !otherOpen(), limitMs, pause))) return { ok: false, text: "Nothing was opened: the other window stayed open. Click again when you are ready." };
  }
  let reason = "";
  const open = (asSetup) => openTorBrowser({ setup: asSetup, url: page, log: () => {}, error: (m) => (reason = m), deps });
  if ((await open(setup)) !== 0) return { ok: false, text: reason };
  if (!setup) return { ok: true, text: "The private window is open: everything in it, MetaMask included, goes through Tor." };
  report(`The setup window is open at MetaMask's page. ${SETUP_STEPS} Then close the window: ETHPS opens again in the private window.`);
  // A window that does not show up within a minute (it did not start, or its lock is not seen) is not waited for.
  if (!(await until(() => windowMode(dir) === "setup", 60_000, pause))) {
    return { ok: true, text: `The setup window is open. ${SETUP_STEPS} Then close it and click Open the private window.` };
  }
  if (!(await until(() => windowMode(dir) === null, setupLimitMs, pause))) {
    return { ok: false, text: "The setup window is still open. When you are done, close it and click Open the private window." };
  }
  if ((await open(false)) !== 0) return { ok: false, text: `MetaMask is set up, but the private window did not open: ${reason}` };
  return { ok: true, text: "MetaMask is set up. ETHPS is open again in the private window, where everything goes through Tor." };
}

/** True when something accepts connections at host:port within `timeoutMs`. */
export function reachable(host, port, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/** `./ethps browser [--chrome|--firefox]` (parsed flags): which browser was asked for, or null (Chrome, else Firefox). */
export function browserChoice(flags = {}) {
  if (flags.firefox === true) return "firefox";
  if (flags.chrome === true) return "chrome";
  return null;
}

/** The browser to open: { kind, path }. Throws BrowserError when the one asked for (or any) is missing. */
function pickBrowser(choice, finders) {
  const chrome = choice !== "firefox" ? finders.chrome() : null;
  if (chrome) return { kind: "chrome", path: chrome };
  const firefox = choice !== "chrome" ? finders.firefox() : null;
  if (firefox) return { kind: "firefox", path: firefox };
  const wanted = choice === "chrome" ? "Google Chrome or Chromium" : choice === "firefox" ? "Firefox" : "Google Chrome, Chromium or Firefox";
  throw new BrowserError(`${wanted} was not found on this computer, so the private browser window cannot be opened. Install it, then run ./ethps browser again.`);
}

/** The page's address with the private-window marker. */
export function privateWindowUrl(page) {
  const url = new URL(page);
  url.searchParams.set(PRIVATE_WINDOW_PARAM, "1");
  return url.href;
}

/** Whether a proxy is set up for the browser (BROWSER_PROXY_URL or LLM_PROXY_URL). */
export function proxyConfigured(env) {
  return Boolean((env[BROWSER_PROXY_ENV] ?? "").trim() || (env[PROXY_ENV] ?? "").trim());
}

export const NORMAL_BROWSER_QUESTION =
  "Open ETHPS in your normal browser instead? There, MetaMask and some of the page's own requests show your internet address.";

/**
 * What the ETHPS icon does with the page (`ethps open`). Without a proxy: the normal browser, as always.
 * With one, the private window; when that cannot open (Tor not running, no browser), a dialog gives the
 * reason and asks before the normal browser opens ("Don't open" is the default, and no dialog means no).
 * True when the page was opened or the user chose not to; false when nothing could open it.
 */
export async function showPage(page, { env = { ...readEnv(), ...process.env }, open = openUrl, confirm = desktopConfirm, notify = desktopNotify, privateWindow = openTorBrowser } = {}) {
  if (!proxyConfigured(env)) return open(page);
  let reason = "";
  const code = await privateWindow({ url: page, log: () => {}, error: (m) => (reason = m), deps: { env } });
  if (code === 0) {
    notify("ETHPS opened in the private browser window: MetaMask's traffic there goes through Tor.");
    return true;
  }
  if (confirm(`${reason}\n\n${NORMAL_BROWSER_QUESTION}`, "Open normal browser", "Don't open")) return open(page);
  notify("The page was not opened. Fix what the message said, then click the ETHPS icon again.");
  return true;
}

/**
 * Opens the app in the proxied profile. Resolves to an exit code; prints what to fix on failure.
 * `browser`: "chrome", "firefox" or null (Chrome, else Firefox). `url`: the page's address (default: this
 * computer's web port). `deps` replaces the environment, the browser lookups, the proxy check and the
 * launch in tests.
 */
export async function openTorBrowser({ browser = null, url: page = null, setup = false, log = console.log, error = console.error, deps = {} } = {}) {
  const env = deps.env ?? { ...readEnv(), ...process.env };
  try {
    const picked = pickBrowser(browser, { chrome: deps.findChrome ?? findChrome, firefox: deps.findFirefox ?? findFirefox });
    const isolated = Boolean((env[BROWSER_PROXY_ENV] ?? "").trim());
    const name = isolated ? BROWSER_PROXY_ENV : PROXY_ENV;
    const proxy = chromeProxy(env[name], name);
    if (!(await (deps.reachable ?? reachable)(proxy.host, proxy.port))) {
      throw new BrowserError(`The proxy in ${name} is not running, so the browser was not opened (it would have connected without it). Start the proxy (for Tor: tor), wait until it is ready, then run ./ethps browser again.`);
    }
    const url = setup ? METAMASK_STORE[picked.kind] : privateWindowUrl(page ?? `http://localhost:${deps.webPort ?? (await projectSettings())["ports.web"]}/`);
    const launch = deps.launch ?? launchDetached;
    const mode = setup ? "setup" : "tor";
    if (picked.kind === "chrome") {
      const profileDir = deps.profileDir ?? PROFILE_DIR;
      mkdirSync(profileDir, { recursive: true });
      claimMode(profileDir, mode);
      launch(picked.path, chromeArgs({ proxyServer: proxy.server, profileDir, url, pac: setup ? pacScript(proxy) : null }));
    } else {
      // Firefox's proxy settings speak plain HTTP to the proxy: an https:// proxy would be reached unencrypted.
      if (proxy.scheme === "https") {
        throw new BrowserError(`Firefox cannot reach an https:// proxy encrypted, so the browser was not opened. Use socks5h:// (Tor: ${TOR_EXAMPLE}) in ${name}, or ./ethps browser --chrome.`);
      }
      const profileDir = deps.profileDir ?? firefoxProfileDir(picked.path);
      mkdirSync(profileDir, { recursive: true });
      claimMode(profileDir, mode);
      let pacUrl = null;
      if (setup) {
        const pacFile = join(profileDir, "ethps-setup.pac");
        writeFileSync(pacFile, pacScript(proxy));
        pacUrl = pathToFileURL(pacFile).href;
      }
      writeFileSync(join(profileDir, "user.js"), firefoxPrefs(proxy, { pacUrl }));
      launch(picked.path, firefoxArgs({ profileDir, url }));
    }
    const shown = proxy.server.replace(/^socks5:/, "socks5h:");
    if (setup) {
      log(`Opened the setup window at MetaMask's page in the ${picked.kind === "chrome" ? "Chrome Web Store" : "Firefox add-ons store"}.`);
      log(`In this window only Google's and Apple's sign-in pages are reached directly (they refuse Tor), so Google or Apple sees your internet address while you sign in. MetaMask, its node and everything else go through ${shown}.`);
      log("Install MetaMask, sign in, switch it to Sepolia, and turn off Smart Transactions. Then close this window and run ./ethps browser: from then on everything goes through Tor.");
      return 0;
    }
    log(`Opened ${url} in the private ${picked.kind === "chrome" ? "Chrome" : "Firefox"} window: everything in it, MetaMask included, goes through ${shown}.`);
    log(isolated ? "Each site the window contacts gets its own Tor circuit (BROWSER_PROXY_URL)." : ISOLATION_HINT);
    log("Use that window for ETHPS and MetaMask only, and do not sign in to personal accounts in it. First time: install MetaMask there, and turn off its Smart Transactions.");
    return 0;
  } catch (e) {
    if (!(e instanceof BrowserError)) throw e;
    error(e.message);
    return 1;
  }
}

function launchDetached(path, args) {
  const child = spawn(path, args, { detached: true, stdio: "ignore" });
  child.unref();
}
