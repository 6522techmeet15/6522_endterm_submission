/* global process, console, setInterval, setTimeout, URL */
/**
 * `ethps setup-page` (#164): the setup in the browser, for people who never open a terminal. The
 * `Install ETHPS` files at the top of a download find or install Node and run this.
 *
 * It asks what `ethps setup` asks, with buttons, then runs the same steps (components.mjs) and shows a
 * tick or the fix for each. A setup saved before is offered as an upgrade to this version. At the end it
 * can open the app (the installed copy's `ethps open`, as the ETHPS icon does).
 *
 * Only this computer's browser, with this run's link, can use it:
 *   - it listens on 127.0.0.1, on a free port, and checks the Host header;
 *   - the API needs the token from the link's #fragment (made per run, never saved), and the page's own
 *     Origin: the same checks as the control server behind Settings > System (control.mjs);
 *   - the page is a few static files with a strict Content-Security-Policy.
 * It stops when the page says it is done, or after 30 minutes without a request. The uninstall page
 * (uninstall-page.mjs) is served the same way.
 *
 * No dependencies: Node 22 or later (it runs before the JavaScript packages are installed).
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { ethpsHome, readMarker } from "../../packages/shared/config/install.mjs";
import { cancelInstall, evaluate, installedRoot, installMissing } from "./components.mjs";
import { installedOllamaModels } from "./local-models.mjs";
import { API_KEY, API_KEY_ENV, DEFAULT_LOCAL_MODEL, newToken, readEnv, readProfile, writeEnv, writeProfile } from "./config.mjs";
import { controlHandler } from "./control.mjs";
import { currentInstall, isDownload, isInstalledCopy } from "./install.mjs";
import { DOWNLOAD_URL as METAMASK_DOWNLOAD } from "./metamask.mjs";
import { componentsFor, MODELS, NETWORKS, normalizeProfile, servicesFor, USE_LABELS, USES } from "./plan.mjs";
import { MODEL_LABELS } from "./switch.mjs";
import { openUrl, ROOT, setOutputSink, which } from "./system.mjs";
import { torPorts, torProxy } from "./tor.mjs";
import { NOT_ON_WINDOWS, onWindows, passwordProblem as zkapiPasswordProblem, passwordSaved as zkapiPasswordSaved, supported as zkapiSupported } from "./zkapi-client.mjs";

export const PAGE_DIR = join(ROOT, "scripts", "ethps", "setup-page");
// "/" is the page the server was made for (createSetupServer `index`): the setup, or the uninstall page.
const STATIC = {
  "/page.js": ["page.js", "text/javascript"],
  "/setup.js": ["setup.js", "text/javascript"],
  "/uninstall.js": ["uninstall.js", "text/javascript"],
  "/setup.css": ["setup.css", "text/css"],
  "/favicon.svg": ["../assets/ethps.svg", "image/svg+xml"], // the ETHPS icon (#165)
};
export const PAGE_HEADERS = {
  // The fonts come from Google Fonts, as on the wallet page (apps/web/index.html): its stylesheet and font files only.
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};
const IDLE_MS = 30 * 60_000;
/** Lines of installer output kept per step, shown under a step that failed (#324). */
const LOG_LINES = 20;

/**
 * The server: the page's files, and the API under /api/ (POST only: a browser sends Origin with every
 * POST, even to its own address). `routes` as in control.mjs; `index` is the page at /.
 */
export function createSetupServer({ token, routes, dir = PAGE_DIR, index = "index.html", onRequest = () => {} }) {
  const server = createServer((req, res) => {
    onRequest();
    const port = server.address()?.port;
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path.startsWith("/api/")) {
      const origins = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
      return controlHandler({ port, token, origins, routes })(req, res);
    }
    const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
    const file = path === "/" ? [index, "text/html"] : STATIC[path];
    if (!hosts.includes(String(req.headers.host ?? "").toLowerCase())) return void res.writeHead(403).end();
    if (!file || req.method !== "GET") return void res.writeHead(404).end();
    res.writeHead(200, { ...PAGE_HEADERS, "Content-Type": `${file[1]}; charset=utf-8` });
    res.end(readFileSync(join(dir, file[0])));
  });
  return server;
}

/** The profile from the page's answers, checked as `ethps setup` checks its options. */
const profileFrom = (body) => normalizeProfile({ uses: body.uses, network: body.network, model: body.model, localModel: body.localModel, documents: true }); // always (#512)

/** The version of the copy at `root`, or null. Exported for uninstall-page.mjs. */
export const versionOf = (root) => {
  try {
    return readMarker(root)?.version ?? JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  } catch {
    return null;
  }
};

/** What the page shows first: this version, an existing install and setup, what was found, the choices. */
export function setupState(job) {
  const current = currentInstall(ethpsHome());
  const saved = readProfile();
  const checked = saved ? normalizeProfile(saved) : null;
  const env = readEnv();
  return {
    version: versionOf(ROOT),
    kind: isDownload(ROOT) ? "download" : isInstalledCopy(ROOT) ? "installed" : "clone",
    existing: current ? { id: current.id, version: versionOf(current.path) } : null,
    saved: checked?.ok ? checked.profile : null,
    // A profile from before this field counts as finished.
    finished: saved?.finished !== false,
    found: { claude: Boolean(which("claude")), codex: Boolean(which("codex")) },
    uses: USES.map((id) => ({ id, label: USE_LABELS[id] })),
    networks: NETWORKS,
    models: MODELS.map((id) => ({ id, label: MODEL_LABELS[id] })),
    // Ollama models already on this computer (#464): offered so setup can skip the download.
    localModels: installedOllamaModels().map(({ name, sizeBytes }) => ({ name, sizeBytes })),
    defaultLocalModel: DEFAULT_LOCAL_MODEL,
    keys: Object.fromEntries(Object.entries(API_KEY_ENV).map(([provider, name]) => [provider, Boolean(env[name])])),
    // zkAPI on Sepolia (zkapi-client.mjs): whether ETHPS can install its client here, and whether the access
    // password is saved (never the password).
    zkapi: { supported: zkapiSupported(), passwordSaved: zkapiPasswordSaved(), unavailable: onWindows() ? NOT_ON_WINDOWS : "" },
    // Optional settings (#326): only whether each is set, never its value.
    extras: Object.fromEntries(Object.keys(EXTRAS).map((name) => [name, Boolean(env[name])])),
    job,
  };
}

/**
 * Optional settings the page offers (#326), each checked before it is saved in .env. Empty means "leave
 * it as it is", so a saved value is never cleared by mistake.
 */
export const EXTRAS = {
  SAFE_BROWSING_API_KEY: (v) => API_KEY.test(v),
  ETHERSCAN_API_KEY: (v) => API_KEY.test(v),
  VITE_RPC_URL: (v) => /^https?:\/\/[^\s]{3,500}$/.test(v),
  // socks5h:// (names resolved by the proxy, as Tor needs) or http(s)://; plain socks5:// leaks DNS (.env.example).
  LLM_PROXY_URL: (v) => /^(socks5h|https?):\/\/[^\s]{3,300}$/.test(v),
};
const EXTRA_PROBLEMS = {
  SAFE_BROWSING_API_KEY: "That Safe Browsing key can't be right: paste it again, without spaces.",
  ETHERSCAN_API_KEY: "That Etherscan key can't be right: paste it again, without spaces.",
  VITE_RPC_URL: "The RPC address must start with https:// (or http://).",
  LLM_PROXY_URL: "The proxy must start with socks5h:// (for Tor: socks5h://127.0.0.1:9050), http:// or https://.",
};

/** Setup's answer when Tor was chosen but does not answer on 9050 or 9150 (#511). */
export const TOR_NOT_FOUND =
  "Tor is not running on this computer. Install Tor (torproject.org) and start it, or open Tor Browser and keep it open, then click Install again. Or choose to connect directly: you can switch to Tor later in Settings > System.";

/** The optional settings in a request: { ok, values } or { ok: false, message }. Exported for tests. */
export function extrasFrom(body) {
  const values = {};
  for (const name of Object.keys(EXTRAS)) {
    const v = typeof body?.extras?.[name] === "string" ? body.extras[name].trim() : "";
    if (!v) continue;
    if (!EXTRAS[name](v)) return { ok: false, message: EXTRA_PROBLEMS[name] };
    values[name] = v;
  }
  return { ok: true, values };
}

/** Rows for the page: each step, whether it is there already, and what it needs. */
const rowsOf = (rows) => rows.map((r) => ({ id: r.id, label: r.c.label, ok: r.status.ok, detail: r.status.detail ?? "", optional: Boolean(r.c.optional), downloadMb: r.status.ok ? 0 : (r.c.downloadMb ?? 0) }));

/**
 * Saves the profile (and an API key, into .env) and runs every missing step, telling `onStep` about each.
 * Resolves to { ok, afters }: `afters` are the clients' "what to do next" lines.
 */
export async function runSetup(profile, apiKey, onStep, steps, cancel = {}, zkapiPassword = "") {
  if (apiKey) writeEnv({ [API_KEY_ENV[profile.model]]: apiKey });
  writeProfile(profile, { finished: false });
  // zkapiPassword: saved by the zkapi-client step, after it installs the client.
  const ctx = { profile, yes: true, interactive: false, page: true, cancel, zkapiPassword };
  const rows = await evaluate(componentsFor(profile, { download: isDownload(ROOT) }), ctx);
  steps(rowsOf(rows));
  const ok = await installMissing(rows, ctx, onStep);
  writeProfile(profile, { finished: ok });
  // The wallet checklist on the last screen (#329): whether a wallet extension was found, and the network.
  const metamask = rows.find((r) => r.id === "metamask");
  const wallet = { found: Boolean(metamask?.status.ok), download: METAMASK_DOWNLOAD, network: profile.network };
  return { ok, afters: rows.map((r) => r.c.after).filter(Boolean), wallet };
}

/** Starts the app from the installed copy (as the ETHPS icon does); the page it opens is ETHPS's own. */
export function openInstalled() {
  const root = installedRoot() ?? ROOT;
  const child = spawn(process.execPath, [join(root, "scripts", "ethps", "cli.mjs"), "open"], { cwd: root, detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => {});
  child.unref();
  return { ok: true };
}

/** The API. Everything but `quit` has a default and is replaced in tests. */
export function setupRoutes({
  quit,
  run = runSetup,
  open = openInstalled,
  state = setupState,
  plan = (profile) => evaluate(componentsFor(profile, { download: isDownload(ROOT) }), { profile, yes: true, interactive: false }),
  env = readEnv,
  savedProfile = readProfile,
  saveExtras = writeEnv,
  // Whether ETHPS installs the zkAPI client here, and whether its access password is saved (zkapi-client.mjs).
  zkapiClient = () => ({ supported: zkapiSupported(), passwordSaved: zkapiPasswordSaved(), unavailable: onWindows() ? NOT_ON_WINDOWS : "" }),
  findTor = torPorts,
}) {
  let job = null;
  let cancel = {};
  const bad = (error, message) => [400, { error, message }];
  // zkAPI on Windows (#580), also when it comes from a saved setup (Upgrade).
  const zkapiRefused = (profile) => (profile.uses.includes("chat") && profile.model === "zkapi" ? zkapiClient().unavailable : "");
  return {
    "POST /api/state": async () => [200, state(job)],
    "POST /api/plan": async (body) => {
      const checked = profileFrom(body);
      if (!checked.ok) return bad("BAD_CHOICE", checked.problems.join(" "));
      if (zkapiRefused(checked.profile)) return bad("UNSUPPORTED", zkapiRefused(checked.profile));
      return [200, { rows: rowsOf(await plan(checked.profile)) }];
    },
    // Tor (#511): the ports where it answers now, for the page's "Hide your internet address" question.
    "POST /api/tor": async () => [200, { found: await findTor() }],
    "POST /api/install": async (body) => {
      if (job?.running) return [409, { error: "BUSY", message: "Setup is still running. Wait for it to finish." }];
      const saved = savedProfile();
      const checked = body.upgrade === true ? (saved ? normalizeProfile(saved) : { ok: false, problems: ["There is no saved setup to upgrade. Choose your answers instead."] }) : profileFrom(body);
      if (!checked.ok) return bad("BAD_CHOICE", checked.problems.join(" "));
      if (zkapiRefused(checked.profile)) return bad("UNSUPPORTED", zkapiRefused(checked.profile));
      const profile = checked.profile;
      const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
      const keyName = API_KEY_ENV[profile.model];
      if (apiKey && (!keyName || !API_KEY.test(apiKey))) return bad("BAD_KEY", "That API key can't be right: paste it again, without spaces or line breaks.");
      if (profile.uses.includes("chat") && keyName && !apiKey && !env()[keyName]) return bad("KEY_NEEDED", `${profile.model} needs an API key. Paste it in the key field.`);
      // zkAPI's Sepolia access password, where ETHPS installs the client: without it the client does not start and the
      // zkAPI chat cannot work, so it is asked for like an API key (#510). (A terminal setup may still leave it for later.)
      const zkapiPassword = profile.model === "zkapi" && typeof body.zkapiPassword === "string" ? body.zkapiPassword.trim() : "";
      if (zkapiPassword && zkapiPasswordProblem(zkapiPassword)) return bad("BAD_PASSWORD", zkapiPasswordProblem(zkapiPassword));
      const zk = profile.uses.includes("chat") && profile.model === "zkapi" && !zkapiPassword ? zkapiClient() : null;
      if (zk?.supported && !zk.passwordSaved) {
        return bad("PASSWORD_NEEDED", "zkAPI needs its Sepolia access password: paste it in the password field under the model choices. Without it the zkAPI chat cannot work.");
      }
      const extras = extrasFrom(body);
      if (!extras.ok) return bad("BAD_SETTING", extras.message);
      // "Hide your internet address" (#511): Tor must answer now; a proxy typed in the optional settings wins.
      if (profile.uses.includes("chat") && !extras.values.LLM_PROXY_URL) {
        if (body.tor === "tor") {
          const found = await findTor();
          if (!found.length) return bad("NO_TOR", TOR_NOT_FOUND);
          extras.values.LLM_PROXY_URL = torProxy(found[0]);
        } else if (body.tor === "direct" && env().LLM_PROXY_URL) extras.values.LLM_PROXY_URL = "";
      }
      if (Object.keys(extras.values).length) saveExtras(extras.values);
      // download / claude: the last screen's notes on deleting the unpacked folder and Claude Code's permission prompt (#330).
      job = { running: true, ok: null, cancelled: false, chat: servicesFor(profile).length > 0, download: isDownload(ROOT), claude: profile.uses.includes("claude"), steps: [], afters: [] };
      const current = job;
      cancel = {};
      const thisCancel = cancel;
      let active = null;
      const onStep = (id, stepState, text) => {
        const step = current.steps.find((s) => s.id === id);
        if (!step) return;
        // A new run of a step starts with an empty log; a retry ("running" with a text) keeps the old lines.
        if (stepState === "running" && !text) step.log = [];
        Object.assign(step, { state: stepState, text });
        active = stepState === "running" ? step : null;
      };
      // Installer output: the running step's latest line is its progress, its last lines explain a failure.
      setOutputSink((line) => {
        if (!active) return;
        active.log = [...(active.log ?? []), line.slice(0, 300)].slice(-LOG_LINES);
      });
      const steps = (rows) => {
        current.steps = rows.map((r) => ({ id: r.id, label: r.label, state: r.ok ? "ok" : "todo", text: r.detail, optional: r.optional }));
      };
      void run(profile, apiKey, onStep, steps, thisCancel, zkapiPassword)
        .then((result) => Object.assign(current, { running: false, ok: result.ok, cancelled: Boolean(thisCancel.cancelled), afters: result.afters, wallet: result.wallet ?? null }))
        .catch((e) => {
          // error-message-ok: for the team; the page shows the plain message below
          console.error(`Setup stopped because of an unexpected problem: ${e instanceof Error ? e.stack : e}`);
          Object.assign(current, { running: false, ok: false, error: "Setup stopped because of an unexpected problem in ETHPS itself, not your internet connection. Its details are in the Install ETHPS window (the terminal that opened this page). Click Try again (everything already done is skipped); if it stops again, report the problem with those details." });
        })
        .finally(() => setOutputSink(null));
      return [202, { accepted: true }];
    },
    "POST /api/cancel": () => {
      if (!job?.running) return [409, { error: "NOT_RUNNING", message: "Setup has already stopped, so there is nothing to cancel. Click Try again to start it again." }];
      cancelInstall(cancel);
      return [202, { cancelling: true }];
    },
    // error-message-ok: a route name, not a message
    "POST /api/open": async () => [200, await open()],
    "POST /api/quit": () => {
      setTimeout(quit, 100);
      return [200, { ok: true }];
    },
  };
}

/**
 * Serves a page of this folder (`index`), opens it in the browser and waits until it is done: the setup
 * page, and the uninstall page (uninstall-page.mjs). `routes(quit)` is its API; `text` what the window says
 * when it opens, closes, or closes after 30 minutes without a request.
 */
export async function servePage({ index, routes, text }) {
  const token = newToken();
  let last = Date.now();
  const quit = () => {
    console.log(text.closed);
    process.exit(0);
  };
  const server = createSetupServer({ token, routes: routes(quit), index, onRequest: () => (last = Date.now()) });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const url = `http://127.0.0.1:${server.address().port}/#${token}`;
  console.log(`${text.opened} If it did not open, open this address there:\n  ${url}`);
  console.log(text.keepOpen);
  if (process.env.ETHPS_NO_BROWSER !== "1" && !openUrl(url)) console.log("No browser could be opened: open the address above yourself.");
  // Only a page left open with nothing happening is closed: a running job keeps polling.
  setInterval(() => {
    if (Date.now() - last <= IDLE_MS) return;
    console.log(text.idle);
    quit();
  }, 60_000).unref();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, quit);
  await new Promise(() => {});
}

/** `ethps setup-page`: serves the page, opens it, and waits until it is done. */
export function runSetupPage() {
  return servePage({
    index: "index.html",
    routes: (quit) => setupRoutes({ quit }),
    text: {
      opened: "ETHPS setup is open in your browser.",
      keepOpen: "Keep this window open until setup is finished. Messages from the installers appear here.",
      closed: "The ETHPS setup page is closed.",
      // #330: say what it means, so nobody wonders whether a half setup is left behind.
      idle: "The setup page was left unused for 30 minutes, so it closed. Nothing was installed unless you clicked Install, and what was installed is kept. Double-click Install ETHPS again to go on.",
    },
  });
}
