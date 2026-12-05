/* global process, console, fetch, AbortSignal, setTimeout */
/**
 * `ethps start`: runs what the saved profile needs, in one terminal with each line labelled, or with
 * `--background` as a detached instance (`ethps stop` and `ethps status` find either through run.json).
 * It first chooses every service's port: the one in ethps.toml [ports], or when another program has it,
 * the first free one in [fallback_ports]. Then it starts each service with all the chosen ports, so the
 * page, its CSP and the servers' allowed origins agree. A service already running is used and left alone,
 * but only when it answers as that ETHPS service (with this setup's token) and was started for the same
 * ports. Ctrl+C, closing the terminal or SIGTERM stop everything it started.
 */
import { spawn, spawnSync } from "node:child_process";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL } from "node:url";
import { allowedOrigins } from "../../apps/mcp/chat-server.mjs";
import { readMarker } from "../../packages/shared/config/install.mjs";
import { ANVIL_CHAIN_ID, anvilRpcUrl } from "../../packages/shared/config/local-chain.mjs";
import { serveEnvFor } from "./local-models.mjs";
import { cancelInstall, COMPONENTS, localModelOnDisk, removeLocalModel } from "./components.mjs";
import { API_KEY, API_KEY_ENV, DEFAULT_LOCAL_MODEL, newToken, readChoice, readEnv, readProfile, settingsModule, writeEnv } from "./config.mjs";
import { createControlServer, errorName } from "./control.mjs";
import { isInstalledCopy } from "./install.mjs";
import { modelEnv } from "./models.mjs";
import { MODELS, NETWORKS, normalizeProfile, servicesFor, USE_LABELS } from "./plan.mjs";
import { checkForUpdate, installUpdate } from "./release.mjs";
import { clearState, logEvent, processAlive, readState, recentEvents, supervisorAlive, writeState } from "./run-state.mjs";
import { applyModel, applyNetwork, applyUses, currentModel, MODEL_LABELS, planModel, planProfile, planUses } from "./switch.mjs";
import { desktopNotify, IS_WINDOWS, openUrl, pnpmCommand, ROOT, setOutputSink, tick, which } from "./system.mjs";
import { openFromPage, profileFor, proxyConfigured, showPage, windowMode } from "./browser.mjs";
import { socksAnswers, TOR_PORTS } from "./tor.mjs";

/**
 * For the Python servers of an installed copy: `uv run` must not sync. A sync there adds the dev group
 * (pytest, ruff) to environments setup made with `uv sync --no-dev`, so the next `ethps doctor` called them out
 * of date, and it can download at start. Setup and `ethps update` sync them; a clone still syncs on start.
 */
const INSTALLED_UV = isInstalledCopy(ROOT) ? { UV_NO_SYNC: "1" } : {};
import { zkapiClientsProblem } from "./zkapi.mjs";
import { ADDRESS, approveWithdrawal, bundleInstalled, clientHome, clientReady, clientStatus, passwordProblem, passwordSaved, quoteWithdrawal, savePassword, supported as zkapiSupported } from "./zkapi-client.mjs";

export { zkapiCheckedHere, zkapiClientProblem, zkapiClientsProblem, zkapiClientUrls } from "./zkapi.mjs";

/**
 * The zkAPI client ETHPS runs is installed and waits only for its Sepolia access password. Its address then has
 * nothing listening, and "Nothing answers ... start zkapi-clientd" would send the user the wrong way: the password
 * note (Settings > zkAPI) says what to do instead.
 */
export const zkapiAwaitsPassword = ({ isSupported = zkapiSupported, installed = bundleInstalled, saved = passwordSaved } = {}) => isSupported() && installed() && !saved();

/** Anvil's first test account: a well-known key that holds only fake ETH on the local chain. */
export const ANVIL_TEST_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // gitleaks:allow (Anvil account #0, public test key)

const COLORS = ["\x1b[36m", "\x1b[35m", "\x1b[33m", "\x1b[32m", "\x1b[34m"];
const RESET = "\x1b[0m";
/** How long the services get to stop after SIGTERM before they are killed. */
const STOP_WAIT_MS = 5000;

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

/** The body of a 2xx answer from 127.0.0.1:`port`, or null (nothing answered within 2 s, or an error status). */
async function answer(port, path, init = {}) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { ...init, signal: AbortSignal.timeout(2000) });
    return response.ok ? await response.text() : null;
  } catch {
    return null;
  }
}

function parsed(text) {
  try {
    return JSON.parse(text ?? "");
  } catch {
    return null;
  }
}

/**
 * How to run each service. `label` starts its output lines and `name` is for messages. `port` names its
 * entry in [ports] and [fallback_ports]. `needs`: the services whose ports it is started with (the chat
 * server and the reader allow only the page's address; the page calls the servers and the chain).
 * `isOurs` tells that the service on a port is this ETHPS service: the chat server and the reader accept
 * this setup's token, Anvil names itself (Hardhat and Ganache use the same port and chain ID), Ollama
 * answers its version route, and the page has its own title, and the zkAPI client answers its health route.
 * `args(port)`: arguments after `cmd` that name the port. `settings` (loaded): app.debug turns on the zkAPI
 * client's log.
 */
export function serviceDefs(settings = null) {
  const env = { ...readEnv(), ...process.env }; // the servers read their tokens the same way
  const corepack = pnpmCommand();
  const health = (header, token) => async (port) => parsed(await answer(port, "/health", { headers: { [header]: token ?? "" } }))?.status === "ok";
  return {
    ollama: {
      label: "ollama",
      name: "Ollama",
      port: "ollama",
      needs: [],
      cmd: ["ollama", "serve"],
      // A model only Ollama's Linux service has is used from its folder (#464).
      env: (port) => ({ ...serveEnvFor(readChoice("localModel") || DEFAULT_LOCAL_MODEL), OLLAMA_HOST: `127.0.0.1:${port}` }),
      isOurs: async (port) => typeof parsed(await answer(port, "/api/version"))?.version === "string",
    },
    // The zkAPI client ETHPS installs (zkapi-client.mjs), when it is ready: the chat server is pointed at it.
    "zkapi-client": {
      label: "zkapi",
      name: "zkAPI client",
      port: "zkapi_client",
      needs: [],
      cmd: [process.execPath, join(ROOT, "scripts", "ethps", "zkapi-client.mjs"), "serve"],
      args: (port) => [String(port)],
      // app.debug only, like the chat server's own log: its lines name no prompt, reply or key.
      env: () => (settings?.["app.debug"] ? { ZKAPI_CLIENT_LOG: join(clientHome(), "serve.log") } : {}),
      isOurs: async (port) => parsed(await answer(port, "/healthz"))?.status === "ok",
    },
    // pnpm anvil keeps the same saved chain as the MCP server's, so the chat page, Claude Code and
    // MetaMask all see one chain, and it survives restarts (a fresh chain confuses MetaMask's numbering).
    anvil: {
      label: "anvil",
      name: "local chain",
      port: "anvil",
      needs: [],
      cmd: [...corepack, "anvil"],
      isOurs: async (port) => {
        const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "web3_clientVersion", params: [] });
        const version = parsed(await answer(port, "/", { method: "POST", headers: { "Content-Type": "application/json" }, body }))?.result;
        return typeof version === "string" && version.startsWith("anvil/");
      },
    },
    "chat-server": {
      label: "chat",
      name: "chat server",
      port: "chat_server",
      needs: ["web", "ollama"],
      cmd: [...corepack, "chat:server"],
      // An installer's models live outside the code (models.mjs); cli.mjs start checked them already. Not
      // usable: no env, so the guard finds no model and refuses every message (it fails closed).
      env: () => ({ ...(modelEnv(ROOT).env ?? {}), ...INSTALLED_UV }),
      isOurs: health("X-Chat-Token", env.CHAT_TOKEN),
    },
    "document-reader": {
      label: "reader",
      name: "document reader",
      port: "document_reader",
      needs: ["web"],
      cmd: ["uv", "run", "python", "-m", "reader.server"],
      cwd: join(ROOT, "packages", "security", "document_reader"),
      env: () => ({ PYTHONPATH: join(ROOT, "packages", "agent"), ...INSTALLED_UV }),
      isOurs: health("X-Reader-Token", env.READER_TOKEN),
    },
    web: {
      label: "web",
      name: "page",
      port: "web",
      needs: ["chat-server", "document-reader", "anvil"],
      cmd: [...corepack, "dev:web"],
      // apps/web/index.html's title.
      isOurs: async (port) => (await answer(port, "/"))?.includes("<title>ETHPS wallet assistant</title>") ?? false,
    },
  };
}

function portOpen(port, host = "127.0.0.1") {
  return new Promise((resolvePort) => {
    const socket = createConnection({ port, host });
    socket.setTimeout(800);
    socket.once("connect", () => {
      socket.destroy();
      resolvePort(true);
    });
    socket.once("error", () => resolvePort(false));
    socket.once("timeout", () => {
      socket.destroy();
      resolvePort(false);
    });
  });
}

/** "ours" (this ETHPS service answers there), "taken" (something else does) or "free". */
async function portState(def, port) {
  if (await def.isOurs(port)) return "ours";
  return (await portOpen(port)) ? "taken" : "free";
}

/**
 * The port for each service, and whether one already running there is used: { [id]: { port, running } },
 * or the message to print when a service has no port left.
 *
 * A service keeps its [ports] port unless another program has it. One of ours already running there was
 * started by hand or by an earlier run, with the [ports] ports, so it is used only while every service it
 * `needs` keeps its [ports] port too; otherwise it is left alone and a new one starts on a fallback port.
 * Anvil and Ollama need nothing, so one of them found on a fallback port is used as well.
 */
async function choosePorts(services, defs, settings, portChoices, say = console.log) {
  const main = Object.fromEntries(await Promise.all(services.map(async (id) => [id, await portState(defs[id], settings[`ports.${defs[id].port}`])])));
  const moved = new Set(services.filter((id) => main[id] === "taken"));
  for (let changed = true; changed; ) {
    changed = false;
    for (const id of services) {
      if (main[id] !== "ours" || moved.has(id) || !defs[id].needs.some((need) => moved.has(need))) continue;
      moved.add(id);
      changed = true;
    }
  }
  const chosen = {};
  for (const id of services) {
    const def = defs[id];
    const [first, ...fallbacks] = portChoices(settings, def.port);
    if (!moved.has(id)) {
      chosen[id] = { port: first, running: main[id] === "ours" };
      continue;
    }
    for (const port of fallbacks) {
      const state = await portState(def, port);
      if (state === "free" || (state === "ours" && def.needs.length === 0)) {
        chosen[id] = { port, running: state === "ours" };
        break;
      }
    }
    if (!chosen[id]) {
      return `No port is free for the ${def.name}: ${[first, ...fallbacks].join(", ")} are all in use. Close a program that uses one of them, or add a free port to fallback_ports.${def.port} in ethps.local.toml, then run ./ethps start again.`;
    }
    logEvent("port-fallback", { service: id, port: chosen[id].port });
    say(
      main[id] === "taken"
        ? `${def.label}: port ${first} is taken by another program; using ${chosen[id].port}.`
        : `${def.label}: the ${def.name} on port ${first} was started for other ports, so it is left alone; using ${chosen[id].port}.`,
    );
  }
  return chosen;
}

/* ------------------------------------------------------------------ services' output */

/** How many of a service's latest output lines the background instance keeps, in memory only. */
export const TAIL_LINES = 200;

/** The last `max` lines pushed. Memory only: a service's output is never written to a file (#161). */
export function tailBuffer(max = TAIL_LINES) {
  const lines = [];
  return {
    push(line) {
      lines.push(line);
      if (lines.length > max) lines.shift();
    },
    lines: () => [...lines],
  };
}

/** Calls `onLine` for each line a stream prints. */
function eachLine(stream, onLine) {
  let rest = "";
  stream.on("data", (chunk) => {
    const lines = (rest + chunk.toString()).split(/\r?\n/);
    rest = lines.pop() ?? "";
    for (const line of lines) onLine(line);
  });
  stream.on("end", () => {
    if (rest) onLine(rest);
    rest = "";
  });
}

/* ------------------------------------------------------------------ stopping processes */

const running = (children) => children.filter((child) => child.exitCode === null && child.signalCode === null);

/** Signals a process and everything it started (its process group; on Windows its process tree, killed at once). */
function signalPid(pid, signal) {
  if (IS_WINDOWS) {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  }
}

/** SIGTERM to every child, then SIGKILL to any still running after STOP_WAIT_MS. */
/**
 * True while any process of the group a child leads is alive. A service is a chain (pnpm → uv → python):
 * the first can exit while the last still holds the port, so stopping waits for the whole group.
 */
function groupAlive(pid) {
  if (IS_WINDOWS) return false; // taskkill /T /F has already ended the tree
  try {
    process.kill(-pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

/** SIGTERM to every child's group, then SIGKILL to any group still alive after STOP_WAIT_MS. */
export async function stopAll(children) {
  const pids = children.map((c) => c.pid).filter(Number.isInteger);
  const alive = () => children.filter((c) => running([c]).length || groupAlive(c.pid));
  for (const child of alive()) signalPid(child.pid, "SIGTERM");
  for (const until = Date.now() + STOP_WAIT_MS; alive().length && Date.now() < until; ) await sleep(200);
  for (const child of alive()) signalPid(child.pid, "SIGKILL");
  for (const until = Date.now() + 2000; pids.some(groupAlive) && Date.now() < until; ) await sleep(100);
}

/** The same for PIDs this process did not start (services left by an instance that is gone). */
async function stopPids(pids) {
  for (const pid of pids) signalPid(pid, "SIGTERM");
  for (const until = Date.now() + STOP_WAIT_MS; pids.some(processAlive) && Date.now() < until; ) await sleep(200);
  for (const pid of pids.filter(processAlive)) signalPid(pid, "SIGKILL");
}

/* ------------------------------------------------------------------ launching */

/**
 * Starts services and watches them. `out(id, line)` receives every line a service prints; `log` records
 * start/stop events; `onStarted(id, pid)` is called once a service is launched.
 *
 *   launch(services, chosen, env, { timeoutMs, afterReady, envFor }) → { ok: true } or
 *       { ok: false, id, reason: "not-found" | "exited" | "timeout", code }   (stops nothing itself)
 *   onExit(handler)   handler({ id, code, signal }) when a service stops on its own after launch()
 *   stop(ids?)        stops these services (default: every one started here; then nothing more starts)
 *   running(id)       true while a service started here runs
 */
export function createSupervisor({ defs, out, log = logEvent, onStarted = () => {} }) {
  /** id → the running child. */
  const children = new Map();
  /** Services being stopped on purpose: their exit is not a failure. */
  const stoppingIds = new Set();
  let stopping = false;
  let launching = false;
  let failure = null;
  let exitHandler = () => {};

  async function launch(services, chosen, env, { timeoutMs = () => 60_000, afterReady = async () => {}, envFor = () => ({}) } = {}) {
    launching = true;
    failure = null;
    try {
      for (const id of services) {
        const def = defs[id];
        const { port, running: alreadyRunning } = chosen[id];
        if (alreadyRunning) {
          log("reused", { service: id, port });
          continue;
        }
        const [cmd, ...args] = [...def.cmd, ...(def.args?.(port) ?? [])];
        const child = spawn(cmd, args, {
          cwd: def.cwd ?? ROOT,
          env: { ...process.env, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0", ...env, ...envFor(id), ...(def.env?.(port) ?? {}) },
          stdio: ["ignore", "pipe", "pipe"],
          shell: IS_WINDOWS,
          detached: !IS_WINDOWS,
          windowsHide: true,
        });
        children.set(id, child);
        if (child.pid) {
          log("starting", { service: id, port, pid: child.pid });
          onStarted(id, child.pid);
        }
        eachLine(child.stdout, (line) => out(id, line));
        eachLine(child.stderr, (line) => out(id, line));
        const quiet = () => stopping || stoppingIds.has(id) || children.get(id) !== child;
        child.on("error", () => {
          if (quiet()) return;
          log("not-found", { service: id });
          failure ??= { ok: false, id, reason: "not-found" };
        });
        child.on("exit", (code, signal) => {
          if (quiet()) return;
          children.delete(id);
          log("exited", { service: id, port, code, ...(signal ? { signal } : {}) });
          if (launching) failure ??= { ok: false, id, reason: "exited", code };
          else exitHandler({ id, code, signal });
        });
        // Ready when it answers as itself.
        const until = Date.now() + timeoutMs(id);
        while (!stopping && !failure && !(await def.isOurs(port))) {
          if (Date.now() > until) {
            log("timeout", { service: id, port });
            return { ok: false, id, reason: "timeout" };
          }
          await sleep(500);
        }
        if (failure) return failure;
        if (stopping) return { ok: false, id, reason: "exited", code: null };
        log("healthy", { service: id, port });
        await afterReady(id, port);
      }
      return { ok: true };
    } finally {
      launching = false;
    }
  }

  return {
    launch,
    onExit: (handler) => {
      exitHandler = handler;
    },
    running: (id) => {
      const child = children.get(id);
      return Boolean(child && child.exitCode === null && child.signalCode === null);
    },
    async stop(ids) {
      if (ids === undefined) stopping = true;
      const list = ids ?? [...children.keys()];
      for (const id of list) stoppingIds.add(id);
      await stopAll(list.map((id) => children.get(id)).filter(Boolean));
      for (const id of list) {
        children.delete(id);
        stoppingIds.delete(id);
      }
    },
  };
}

async function deployTestToken(rpcUrl) {
  if (!which("cast")) return false;
  const r = spawnSync("sh", [join(ROOT, "scripts", "chain", "deploy-test-token.sh")], { cwd: ROOT, encoding: "utf8", env: { ...process.env, RPC_URL: rpcUrl } });
  return r.status === 0;
}

function mcpOnlyLines(profile, settings) {
  const clients = profile.uses.filter((u) => u !== "chat").map((u) => USE_LABELS[u]);
  return [
    `Nothing to start here: ${clients.join(" and ")} start the wallet page themselves.`,
    `Open ${clients.join(" or ")} and ask about your wallet, for example "what is my balance?".`,
    `A browser tab opens at http://127.0.0.1:${settings["ports.mcp"]} (or the first free port in fallback_ports.mcp) on the first wallet request: connect MetaMask there.`,
    ...(profile.network === "anvil" ? anvilHelp(false, settings["ports.anvil"]) : []),
  ];
}

function anvilHelp(started, port) {
  return [
    `\nLocal chain${started ? " is running" : ""}: in MetaMask, add the network "Anvil" (RPC ${anvilRpcUrl(port)}, chain ID ${ANVIL_CHAIN_ID}, currency ETH)`,
    `and import this test account (fake ETH, safe to share): ${ANVIL_TEST_KEY}`,
  ];
}

/** What to tell the user when a service did not start. */
/**
 * What to tell the user when a service did not start or stopped. `where`: "terminal" (its output is above),
 * "background" (its last lines are printed below) or "page" (Settings > System, with a Restart button).
 */
function failureMessage(def, result, where) {
  const lines = { terminal: "Read its lines above", background: "Its last lines are below", page: "Its last lines are below" }[where];
  const again = where === "page" ? "then press Restart" : "then run ./ethps start again";
  if (result.reason === "not-found") return `${def.label} could not start: ${def.cmd[0]} was not found. Run ./ethps setup, ${again}.`;
  if (result.reason === "port-taken") return `${def.label} could not restart: another program took its port ${result.port}. Close it, ${again}.`;
  if (result.reason === "timeout") return `${def.label} did not start within the time limit. ${lines}, or run ./ethps doctor, ${again}.`;
  const how = Number.isInteger(result.code) ? `exit code ${result.code}` : `stopped by ${result.signal ?? "a signal"}`;
  return `${def.label} stopped (${how}). ${lines}; fix the problem, ${again}.`;
}

/* ------------------------------------------------------------------ an instance */

/** run.json's instance when it is still running, after cleaning up one left by a crash. */
async function runningInstance() {
  const state = readState();
  if (!state) return null;
  if (supervisorAlive(state)) return state;
  await stopLeftovers(state);
  clearState(state.supervisor.pid);
  logEvent("stale-cleaned");
  return null;
}

/** Stops the services an instance that is gone left running: only ones it started, still answering as ours. */
async function stopLeftovers(state) {
  const defs = serviceDefs();
  const pids = [];
  for (const [id, s] of Object.entries(state.services ?? {})) {
    if (s.reused || !Number.isInteger(s.pid) || !defs[id] || !processAlive(s.pid)) continue;
    if (await defs[id].isOurs(s.port)) pids.push(s.pid);
  }
  if (pids.length) await stopPids(pids);
}

function alreadyRunning(state) {
  console.log(`ETHPS is already running at ${state.url} (${state.supervisor.mode}, started ${new Date(state.supervisor.startedAt).toLocaleString()}). Opening it.`);
  console.log("To stop it: ./ethps stop");
  if (process.env.ETHPS_NO_BROWSER !== "1" && !openUrl(state.url)) console.log(`Open ${state.url} in your browser.`);
  return 0;
}

/** The first port in `choices` nothing listens on, or null. */
async function firstFreePort(choices) {
  for (const port of choices) if (!(await portOpen(port))) return port;
  return null;
}


/**
 * Runs the services a profile needs, until stopped. In the foreground (`background: false`) their output
 * goes to this terminal and Ctrl+C stops them. In the background this is the detached instance that
 * `startBackground` launched: it reports to it over IPC and keeps the services' output in memory only.
 *
 * Either way it runs the control server for Settings > System (control.mjs): the page can see what runs,
 * switch the model or network (the affected services restart in place) and stop ETHPS.
 */
export async function runInstance(initialProfile, { background = false } = {}) {
  const send = (message) => {
    if (process.connected) process.send?.(message);
  };
  const say = background ? (text) => send({ type: "progress", text }) : (text) => console.log(text);
  const fail = (text, tail = []) => {
    if (background) send({ type: "failed", text, tail });
    else console.log(`\n${text}`);
  };

  const existing = await runningInstance();
  if (existing) {
    if (background) send({ type: "ready", url: existing.url, notes: [], already: true });
    else return alreadyRunning(existing);
    return 0;
  }
  const { loadSettings, portChoices, portOverrides } = await settingsModule();
  const settings = loadSettings();
  let profile = initialProfile;
  /** What runs for a profile: the zkAPI client only once it is installed and has its password (zkapi-client.mjs). */
  const servicesOf = (p) => servicesFor(p, { zkapiClient: clientReady() });
  const services = servicesOf(profile);
  if (services.length === 0) {
    for (const line of mcpOnlyLines(profile, settings)) say(line);
    if (background) send({ type: "ready", url: null, notes: [] });
    return 0;
  }
  const mode = background ? "background" : "foreground";
  logEvent("start", { mode });
  const defs = serviceDefs(settings);
  let chosen = await choosePorts(services, defs, settings, portChoices, say);
  if (typeof chosen === "string") {
    fail(chosen);
    return 1;
  }
  // The control server's port and this run's token, which only the page's process gets (never saved).
  const controlPort = await firstFreePort(portChoices(settings, "control"));
  const controlToken = controlPort ? newToken() : "";
  const portsOf = (ch) => ({ ...Object.fromEntries(Object.entries(ch).map(([id, c]) => [defs[id].port, c.port])), ...(controlPort ? { control: controlPort } : {}) });
  // Every service started here gets every chosen port (ETHPS_CHAT_PORT and so on).
  let portEnv = portOverrides(portsOf(chosen));
  const url = `http://localhost:${chosen.web.port}`;
  const state = {
    supervisor: { pid: process.pid, mode, startedAt: new Date().toISOString() },
    url,
    network: profile.network,
    status: "starting",
    control: controlPort ? { port: controlPort } : null,
    services: Object.fromEntries(services.map((id) => [id, { port: chosen[id].port, pid: null, reused: chosen[id].running }])),
  };
  writeState(state);

  const tails = Object.fromEntries(Object.keys(defs).map((id) => [id, tailBuffer()]));
  let quiet = false;
  const out = background
    ? (id, line) => tails[id].push(line)
    : (id, line) => {
        if (quiet) return; // once stopping, the services' complaints about it are noise
        const i = Object.keys(defs).indexOf(id);
        process.stdout.write(`${COLORS[i % COLORS.length]}${defs[id].label.padEnd(7)}|${RESET} ${line}\n`);
      };
  const supervisor = createSupervisor({
    defs,
    out,
    onStarted: (id, pid) => {
      if (state.services[id]) state.services[id].pid = pid;
      writeState(state);
    },
  });
  /** What Settings > System shows besides the services: a job running, the last job's result, a failed service. */
  // update: the last "Check for updates" answer (release.mjs checkForUpdate), until an update is installed.
  // zkapiWithdraw: a withdrawal of the zkAPI deposit asked for in Settings > System, apart from `busy` (it can take
  // minutes): { step: "quoting" | "quoted" | "withdrawing" | "done" | "failed", quote?, state?, text }.
  const runtime = { busy: null, result: null, failure: null, update: null, browser: null, steps: [], cancel: null, zkapiWithdraw: null };
  /** The `ethps uninstall-page` that Settings > System opened, while it runs. */
  let uninstallPage = null;
  const marker = readMarker(ROOT);
  const version = { current: marker?.version ?? null, kind: marker ? (marker.data ? "installed" : "download") : "clone" };
  const failureInfo = (result) => ({ service: result.id, name: defs[result.id].name, text: failureMessage(defs[result.id], result, "page"), tail: tails[result.id].lines() });

  let control = null;
  let stopping = false;
  /** Stops everything started here, then exits with `code`. */
  const shutdown = async (code) => {
    if (stopping) return;
    stopping = true;
    quiet = true;
    if (!background) console.log("\nStopping everything ETHPS started…");
    logEvent("stopping");
    control?.close();
    await supervisor.stop();
    clearState(process.pid);
    logEvent("stopped");
    process.exit(code);
  };
  // SIGHUP: the terminal was closed. Without it Node exits at once and the services keep their ports.
  // (A background instance has no terminal; SIGTERM comes from ./ethps stop.)
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => void shutdown(0));

  /** The address of the zkAPI client ETHPS runs, or null when it does not run one. */
  const zkapiUrl = () => (chosen["zkapi-client"] ? `http://127.0.0.1:${chosen["zkapi-client"].port}/v1` : null);
  /** The settings the chat server runs with: the client ETHPS runs in place of [model.zkapi] base_url. */
  const zkapiSettings = () => (zkapiUrl() ? { ...settings, "model.zkapi.base_url": zkapiUrl() } : settings);

  const launchOptions = {
    // The chat server may download Python packages on its first start, and loads its model before it answers.
    // The zkAPI client prepares its wallet on its first start.
    timeoutMs: (id) => (id === "chat-server" || id === "zkapi-client" ? 180_000 : 60_000),
    afterReady: async (id, port) => {
      if (id !== "anvil") return;
      say(
        (await deployTestToken(anvilRpcUrl(port)))
          ? "anvil: test token (TUSD) is ready."
          : "anvil: could not set up the test token (TUSD); token balances will be empty. Run pnpm deploy:test-token to see why.",
      );
    },
    envFor: (id) => {
      if (id === "web" && controlToken) return { VITE_CONTROL_TOKEN: controlToken };
      if (id !== "chat-server") return {};
      // The wallet page an assistant opens (ports.mcp) uses this chat server too, as its network relay (#466).
      const origins = loadSettings({ env: { ...readEnv(), ...process.env, ...portEnv } })["web.origins"];
      const extra = profile.uses.some((u) => u !== "chat") ? { ETHPS_ALLOWED_ORIGINS: allowedOrigins(origins, portChoices(settings, "mcp")) } : {};
      // The client ETHPS runs takes the place of whatever [model.zkapi] base_url names.
      return chosen["zkapi-client"] ? { ...extra, ZKAPI_BASE_URL: zkapiUrl() } : extra;
    },
  };

  /** Ports for the services `next` adds to the ones started here, or the message when one has no port left. */
  const portsForNew = (next, tell = say) => choosePorts(servicesOf(next).filter((id) => !state.services[id]), defs, settings, portChoices, tell);
  /** The port message for a change to `next`, checked before the change is saved; null when every new service has a port. */
  const noPortFor = async (next) => {
    const ports = await portsForNew(next, () => {});
    return typeof ports === "string" ? ports : null;
  };

  /**
   * Restarts what a change affects, in place: "model" restarts the chat server (and starts or stops Ollama),
   * "network" and "all" restart everything started here. Services found already running are left alone.
   * When a service fails, the page is kept (or brought back) so it can show why.
   */
  async function reconfigure(next, kind) {
    const nextServices = servicesOf(next);
    // A restarted service keeps its port: the services still running were started with it. Only a new one
    // (Ollama, Anvil or the document reader added by the change) chooses a port, and it does so before
    // anything stops, so a change with no free port leaves everything running (#346).
    const fresh = await portsForNew(next);
    if (typeof fresh === "string") return { ok: false, text: fresh };
    // "zkapi": the client's password changed, so it and the chat server (which is pointed at it) restart.
    const affected = (id) => (kind === "zkapi" ? id === "chat-server" || id === "zkapi-client" : kind !== "model" || id === "chat-server" || id === "ollama" || id === "zkapi-client");
    const toStop = Object.keys(state.services).filter((id) => !state.services[id].reused && (affected(id) || !nextServices.includes(id)));
    for (const id of toStop) logEvent("restarting", { service: id, port: state.services[id].port });
    await supervisor.stop(toStop);
    for (const id of Object.keys(state.services)) if (!nextServices.includes(id)) delete state.services[id];
    const toStart = nextServices.filter((id) => !supervisor.running(id) && !state.services[id]?.reused);
    let blocked = null;
    for (const id of toStart.filter((i) => state.services[i])) {
      const port = state.services[id].port;
      for (const until = Date.now() + 10_000; (await portOpen(port)) && Date.now() < until; ) await sleep(250);
      if (await portOpen(port)) blocked ??= { id, reason: "port-taken", port };
      fresh[id] = { port, running: false };
      tails[id] = tailBuffer(); // its last lines are from this run only
    }
    if (blocked) {
      // Start the others anyway, the page included, so it can show what went wrong.
      toStart.splice(0, toStart.length, ...toStart.filter((id) => id !== blocked.id));
      runtime.failure = failureInfo(blocked);
    }
    chosen = { ...Object.fromEntries(Object.entries(chosen).filter(([id]) => nextServices.includes(id))), ...fresh };
    for (const id of toStart) state.services[id] = { port: fresh[id].port, pid: null, reused: fresh[id].running };
    state.network = next.network;
    state.url = `http://localhost:${chosen.web.port}`;
    writeState(state);
    portEnv = portOverrides(portsOf(chosen));
    const result = await supervisor.launch(toStart, fresh, portEnv, launchOptions);
    if (result.ok && blocked) return { ok: false, text: runtime.failure.text };
    if (result.ok) {
      runtime.failure = null;
      return { ok: true };
    }
    runtime.failure = failureInfo(result);
    await supervisor.stop([result.id]);
    if (fresh.web && !fresh.web.running && !supervisor.running("web")) await supervisor.launch(["web"], fresh, portEnv, launchOptions);
    return { ok: false, text: runtime.failure.text };
  }

  /**
   * The context a switch installs with (#327): each step and its latest output line go to runtime.steps,
   * which /status sends, and POST /cancel stops it. Same wording as the setup page (page: true).
   */
  const switchCtx = () => {
    runtime.steps = [];
    runtime.cancel = {};
    let active = null;
    setOutputSink((line) => {
      if (active) active.line = line.slice(0, 300);
    });
    return {
      yes: true,
      interactive: false,
      page: true,
      cancel: runtime.cancel,
      onPlan: (rows) => (runtime.steps = rows.map((r) => ({ id: r.id, label: r.c.label, state: "todo", text: "", line: "" }))),
      onStep: (id, stepState, text) => {
        const step = runtime.steps.find((s) => s.id === id);
        if (!step) return;
        Object.assign(step, { state: stepState, text });
        active = stepState === "running" ? step : null;
      },
    };
  };

  /** The local model left on disk after switching to a hosted one (#327), or null. */
  const leftoverModel = () => {
    if (currentModel().provider === "ollama") return null;
    const name = readChoice("localModel") || DEFAULT_LOCAL_MODEL;
    return localModelOnDisk(name) ? name : null;
  };

  /** Runs a change in the background of the control server: the page polls /status for its result. */
  const job = (name, work) => {
    if (runtime.busy) return [409, { error: "BUSY", message: "ETHPS is still busy with the last change. Wait for it to finish." }];
    runtime.busy = name;
    runtime.result = null;
    runtime.steps = [];
    void (async () => {
      try {
        runtime.result = { ...(await work()), at: new Date().toISOString() };
      } catch (err) {
        // The page gets fixed text; the error's code or class (never its message) goes to the terminal and ethps.log (#353).
        const error = errorName(err);
        say(`Settings > System: the ${name} change failed (${error}).`);
        logEvent("change-failed", { change: name, error });
        runtime.result = { ok: false, text: "That did not finish. Run ./ethps status in a terminal to see what runs.", at: new Date().toISOString() };
      } finally {
        setOutputSink(null);
        runtime.busy = null;
        runtime.cancel = null;
      }
    })();
    return [202, { accepted: true }];
  };
  const bad = (error, message) => [400, { error, message }];
  /** The client ETHPS installs (zkapi-client.mjs): its password, deposit and balance, never a credential. Null without the zkapi model. */
  const zkapiClientNow = async () =>
    profile.model === "zkapi" ? { ...(await clientStatus(chosen["zkapi-client"]?.port ?? settings["ports.zkapi_client"], { keep: true })), withdraw: runtime.zkapiWithdraw } : null;

  const routes = {
    "GET /status": async () => {
      const env = readEnv();
      const list = await Promise.all(
        Object.entries(state.services).map(async ([id, s]) => ({ id, name: defs[id].name, port: s.port, reused: s.reused, healthy: await defs[id].isOurs(s.port) })),
      );
      return [
        200,
        {
          mode,
          startedAt: state.supervisor.startedAt,
          network: profile.network,
          networks: NETWORKS,
          chat: profile.uses.includes("chat"),
          model: currentModel(),
          models: MODELS.map((id) => ({ id, label: MODEL_LABELS[id] })),
          keys: Object.fromEntries(Object.entries(API_KEY_ENV).map(([provider, name]) => [provider, Boolean(env[name])])),
          services: list,
          zkapi: currentModel().provider === "zkapi" ? { url: zkapiSettings()["model.zkapi.base_url"], problem: zkapiAwaitsPassword() ? null : await zkapiClientsProblem(zkapiSettings()) } : null,
          zkapiClient: await zkapiClientNow(),
          busy: runtime.busy,
          result: runtime.result,
          // The running (or last) switch's steps, and what it may leave behind (#327).
          steps: runtime.steps ?? [],
          cancellable: Boolean(runtime.cancel),
          uses: profile.uses,
          documents: Boolean(profile.documents),
          leftovers: { model: leftoverModel() },
          // The Tor guide (#329): the proxy in use (no password) and the OS, for its install steps.
          tor: { proxy: shownProxy({ ...env, ...process.env }.LLM_PROXY_URL), platform: process.platform },
          failure: runtime.failure,
          events: recentEvents(15),
          version,
          update: runtime.update,
          browser: { available: proxyConfigured({ ...env, ...process.env }), open: windowMode(profileFor()), step: runtime.browser },
        },
      ];
    },
    // Only the zkAPI client's state, for the note under the chat box (#508, #509): /status asks much more.
    "GET /zkapi": async () => [200, { zkapiClient: await zkapiClientNow() }],
    // The private window and the setup window (browser.mjs openFromPage). Apart from `busy`: it can wait for
    // a window to close for a long time, and the model or network can change meanwhile.
    "POST /browser": (body) => {
      if (body.mode !== "tor" && body.mode !== "setup") return bad("BAD_CHOICE", "Choose the private window or the setup window.");
      if (runtime.browser?.waiting) return [409, { error: "BUSY", message: runtime.browser.text }];
      runtime.browser = { waiting: true, ok: true, text: "Opening…" };
      void openFromPage({ setup: body.mode === "setup", page: `${state.url}/`, report: (text) => (runtime.browser = { waiting: true, ok: true, text }) })
        .catch(() => ({ ok: false, text: "The window could not be opened. Click the button again; if it still does not open, click Restart above and try once more." }))
        .then((done) => (runtime.browser = { waiting: false, ...done }));
      return [202, { accepted: true }];
    },
    "POST /update/check": () =>
      job("check-update", async () => {
        runtime.update = await checkForUpdate();
        return { ok: runtime.update.ok, text: runtime.update.text };
      }),
    "POST /update/install": () => {
      if (!runtime.update?.canInstall) return bad("NO_UPDATE", "Check for updates first: there is no newer version to install.");
      return job("update", async () => {
        const result = await installUpdate();
        if (result.ok) runtime.update = null;
        return result;
      });
    },
    "POST /model": (body) => {
      const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : undefined;
      const plan = planModel(typeof body.provider === "string" ? body.provider : "", name, readChoice("model") ?? "");
      if (!plan.ok) return bad("BAD_CHOICE", plan.problems.join(" "));
      const checked = planProfile(profile, { model: plan.choices.provider });
      if (!checked.ok) return bad("NO_CHAT", checked.problems.join(" "));
      const provider = plan.choices.provider;
      const keyName = API_KEY_ENV[provider];
      const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
      if (apiKey && (!keyName || !API_KEY.test(apiKey))) return bad("BAD_KEY", "That API key can't be right: paste it again, without spaces or line breaks.");
      if (keyName && !apiKey && !readEnv()[keyName]) return bad("KEY_NEEDED", `${provider} needs an API key. Paste it in the key field.`);
      return job("model", async () => {
        if (apiKey) writeEnv({ [keyName]: apiKey });
        const noPort = await noPortFor(checked.profile);
        if (noPort) return { ok: false, text: noPort };
        const wasLocal = currentModel().provider === "ollama";
        const applied = await applyModel(profile, provider, name, switchCtx());
        if (!applied.ok) return { ok: false, text: applied.problems.join(" ") };
        profile = normalizeProfile(readProfile()).profile;
        const restarted = await reconfigure(profile, "model");
        if (!restarted.ok) return restarted;
        const now = currentModel();
        const left = wasLocal && leftoverModel();
        const note = left ? ` The local model ${left} is still on this computer (about 5 GB): remove it below if you won't switch back.` : "";
        return { ok: true, text: `The chat now uses ${now.provider}${now.name ? ` (${now.name})` : ""}.${note}` };
      });
    },
    "POST /network": (body) => {
      const checked = planProfile(profile, { network: typeof body.network === "string" ? body.network.trim().toLowerCase() : "" });
      if (!checked.ok) return bad("BAD_CHOICE", checked.problems.join(" "));
      return job("network", async () => {
        const noPort = await noPortFor(checked.profile);
        if (noPort) return { ok: false, text: noPort };
        const applied = await applyNetwork(profile, checked.profile.network, switchCtx());
        if (!applied.ok) return { ok: false, text: applied.problems.join(" ") };
        profile = normalizeProfile(readProfile()).profile;
        const restarted = await reconfigure(profile, "network");
        return restarted.ok ? { ok: true, text: `ETHPS now uses ${profile.network}. If your wallet is on another network, the page offers a button to switch it.` } : restarted;
      });
    },
    // Which assistants reach the wallet, and the document reader (#327). The chat page stays: it is this page.
    "POST /uses": (body) => {
      const uses = Array.isArray(body.uses) ? body.uses.filter((u) => typeof u === "string") : undefined;
      const documents = typeof body.documents === "boolean" ? body.documents : undefined;
      const checked = planUses(profile, { uses, documents }, { fromPage: true });
      if (!checked.ok) return bad("BAD_CHOICE", checked.problems.join(" "));
      if (!checked.added.length && !checked.removed.length && checked.profile.documents === profile.documents) return bad("NO_CHANGE", "Nothing to change: those are the choices in use now.");
      return job("uses", async () => {
        const readerBefore = Boolean(profile.documents);
        const noPort = await noPortFor(checked.profile);
        if (noPort) return { ok: false, text: noPort };
        const applied = await applyUses(profile, { uses, documents }, switchCtx());
        if (!applied.ok) return { ok: false, text: applied.problems.join(" ") };
        profile = normalizeProfile(readProfile()).profile;
        if (Boolean(profile.documents) !== readerBefore) {
          const restarted = await reconfigure(profile, "all");
          if (!restarted.ok) return restarted;
        }
        const names = (list) => list.map((u) => USE_LABELS[u]).join(" and ");
        const parts = [applied.added.length ? `Added ${names(applied.added)}.` : "", applied.removed.length ? `Removed ${names(applied.removed)}.` : ""];
        if (Boolean(profile.documents) !== readerBefore) parts.push(profile.documents ? "The document reader is on." : "The document reader is off.");
        const restart = applied.added.length ? ` Restart ${names(applied.added)} (or type /reload-plugins in Claude Code) to use it.` : "";
        return { ok: true, text: `${parts.filter(Boolean).join(" ")}${restart}` };
      });
    },
    // Uninstall (#328): opens the uninstall page, the same one Uninstall ETHPS opens (#484), so every way to
    // uninstall asks the same questions: each part of the data, each Ollama model, each tool ETHPS installed.
    // A detached `ethps uninstall-page` serves it, since uninstalling stops this server; it starts outside
    // ETHPS's folders (cwd), so nothing it removes is held open. Nothing is removed until the user confirms there.
    "POST /uninstall": () => {
      if (runtime.busy) return [409, { error: "BUSY", message: "ETHPS is still busy with the last change. Wait for it to finish." }];
      // A second click while that page is still open opens no second one.
      if (uninstallPage?.exitCode === null) return [202, { opened: true }];
      uninstallPage = spawn(process.execPath, [join(ROOT, "scripts", "ethps", "cli.mjs"), "uninstall-page"], { cwd: tmpdir(), detached: true, stdio: "ignore", windowsHide: true });
      uninstallPage.on("error", () => (uninstallPage = null));
      uninstallPage.unref();
      return [202, { opened: true }];
    },
    // Tor (#329): find it, switch to it, switch it off. Each switch restarts what ETHPS started.
    "POST /tor/check": async () => {
      const found = [];
      for (const port of TOR_PORTS) if (await socksAnswers(port)) found.push(port);
      return [200, { found }];
    },
    "POST /tor/use": async (body) => {
      const port = Number(body.port);
      if (!TOR_PORTS.includes(port)) return bad("BAD_CHOICE", "Choose Tor's port: 9050 (the tor service) or 9150 (Tor Browser).");
      if (!(await socksAnswers(port))) return bad("NO_TOR", `Tor is not answering on port ${port}. Start Tor (or open Tor Browser), then click Check for Tor again.`);
      return job("tor", async () => {
        writeEnv({ LLM_PROXY_URL: `socks5h://127.0.0.1:${port}` });
        const restarted = await reconfigure(profile, "all");
        return restarted.ok ? { ok: true, text: `ETHPS now sends hosted-model messages, wallet reads and link checks through Tor (port ${port}).${port === 9150 ? " Keep Tor Browser open while you use ETHPS." : ""}` } : restarted;
      });
    },
    "POST /tor/off": () =>
      job("tor", async () => {
        writeEnv({ LLM_PROXY_URL: "" });
        const restarted = await reconfigure(profile, "all");
        return restarted.ok ? { ok: true, text: "Tor is off: ETHPS connects directly again." } : restarted;
      }),
    // The zkAPI Sepolia access password (zkapi-client.mjs): saved owner-only, then the client starts (or restarts)
    // and the chat server is pointed at it. The password is never logged, shown or sent back.
    "POST /zkapi/password": (body) => {
      if (profile.model !== "zkapi") return bad("NOT_ZKAPI", "The chat does not use zkAPI. Choose the zkAPI model first.");
      const problem = passwordProblem(body.password);
      if (problem) return bad("BAD_PASSWORD", problem);
      return job("zkapi", async () => {
        savePassword(body.password);
        if (!clientReady()) return { ok: false, text: "The password is saved, but the zkAPI client is not installed. Run ./ethps setup again." };
        const restarted = await reconfigure(profile, "zkapi");
        return restarted.ok ? { ok: true, text: "The password is saved and the zkAPI client is starting. Its deposit shows below." } : restarted;
      });
    },
    // Withdrawing the zkAPI deposit (zkapi-client.mjs): a quote first, which reserves the whole balance for it, then
    // the user's approval of that quote; ETHPS then follows the withdrawal and restarts the client, which opens a new
    // deposit once funded. Only the page's clicks reach these, never the chat model.
    "POST /zkapi/withdraw/quote": (body) => {
      const destination = typeof body.destination === "string" ? body.destination.trim() : "";
      if (!chosen["zkapi-client"]) return bad("NOT_RUNNING", "The zkAPI client is not running.");
      if (!ADDRESS.test(destination)) return bad("BAD_ADDRESS", "Enter an Ethereum address (0x and 40 hexadecimal characters).");
      if (["quoting", "withdrawing"].includes(runtime.zkapiWithdraw?.step)) return [409, { error: "BUSY", message: "A withdrawal is already being prepared or sent. Wait for it." }];
      // error-message-ok: a progress line the page shows while the quote is made, not an error
      runtime.zkapiWithdraw = { step: "quoting", text: "Asking the zkAPI client for a quote…" };
      void quoteWithdrawal(chosen["zkapi-client"].port, destination)
        .catch(() => ({ ok: false, text: "The quote could not be made. Try again." }))
        .then((r) => (runtime.zkapiWithdraw = r.ok ? { step: "quoted", quote: r.quote, text: "" } : { step: "failed", text: r.text }));
      return [202, { accepted: true }];
    },
    "POST /zkapi/withdraw/approve": (body) => {
      const quote = runtime.zkapiWithdraw?.step === "quoted" ? runtime.zkapiWithdraw.quote : null;
      if (!quote || body.quoteId !== quote.id) return bad("NO_QUOTE", "That quote is no longer the current one. Get a new quote.");
      if (!chosen["zkapi-client"]) return bad("NOT_RUNNING", "The zkAPI client is not running.");
      runtime.zkapiWithdraw = { step: "withdrawing", quote, text: "Approved. Sending the withdrawal…" };
      logEvent("zkapi-withdraw", { step: "approved" });
      void approveWithdrawal(chosen["zkapi-client"].port, quote, {
        onState: (state) => runtime.zkapiWithdraw?.step === "withdrawing" && (runtime.zkapiWithdraw = { ...runtime.zkapiWithdraw, state, text: state.message }),
        stopped: () => stopping,
      })
        .catch(() => ({ ok: false, text: "Following the withdrawal failed. The zkAPI client keeps going with it; check again in a minute." }))
        .then(async (r) => {
          logEvent("zkapi-withdraw", { step: r.ok ? "done" : "stopped" });
          runtime.zkapiWithdraw = r.ok ? { step: "done", quote, state: r.state, text: "" } : { step: "failed", quote, state: r.state, text: r.text };
          // The closed deposit is replaced by a new one once ETH arrives: `serve` opens it when it starts.
          if (r.ok && !runtime.busy) await reconfigure(profile, "zkapi").catch(() => {});
        });
      return [202, { accepted: true }];
    },
    "POST /zkapi/withdraw/dismiss": () => {
      if (["quoting", "withdrawing"].includes(runtime.zkapiWithdraw?.step)) return [409, { error: "BUSY", message: "Wait for the withdrawal step under way to finish." }];
      runtime.zkapiWithdraw = null;
      return [200, { ok: true }];
    },
    "POST /cancel": () => {
      if (!runtime.cancel) return [409, { error: "NOT_RUNNING", message: "Nothing is being installed now, so there is nothing to cancel." }];
      cancelInstall(runtime.cancel);
      return [202, { cancelling: true }];
    },
    "POST /remove-model": () => {
      const name = leftoverModel();
      if (!name) return bad("NO_MODEL", "There is no unused local model to remove: it is in use, or already gone.");
      return job("remove-model", async () =>
        (await removeLocalModel(name)) ? { ok: true, text: `Removed the local model ${name}.` } : { ok: false, text: `The local model ${name} could not be removed. Click the button again in a minute.` },
      );
    },
    "POST /restart": () =>
      job("restart", async () => {
        const restarted = await reconfigure(profile, "all");
        return restarted.ok ? { ok: true, text: "ETHPS restarted." } : restarted;
      }),
    "POST /stop": () => {
      setTimeout(() => void shutdown(0), 200);
      return [202, { stopping: true }];
    },
  };
  if (controlPort) {
    // The page's own addresses, for the ports chosen now (a restart may move the page to a fallback port).
    const origins = () => loadSettings({ env: { ...readEnv(), ...process.env, ...portEnv } })["web.origins"];
    control = createControlServer({ port: controlPort, token: controlToken, origins, routes });
    control.on("error", (err) => {
      control = null; // the page then says Settings > System is not available
      const error = errorName(err);
      say(`Settings > System is not available: the control server could not listen on port ${controlPort} (${error}).`);
      logEvent("control-failed", { port: controlPort, error });
    });
    control.listen(controlPort, "127.0.0.1");
  }

  for (const id of services) if (chosen[id].running) say(`${defs[id].label}: already running on port ${chosen[id].port}; using it.`);
  const result = await supervisor.launch(services, chosen, portEnv, launchOptions);
  if (stopping) return 1;
  if (!result.ok) {
    fail(failureMessage(defs[result.id], result, background ? "background" : "terminal"), background ? tails[result.id].lines() : []);
    return shutdown(1);
  }
  supervisor.onExit(({ id, code, signal }) => {
    // Without the page nothing can show or fix the problem, so everything stops; otherwise the page shows it.
    if (id === "web" || !control) {
      if (!background) console.log(`\n${defs[id].label} stopped (exit code ${code}). Read its lines above, fix the problem, then run ./ethps start again.`);
      void shutdown(1);
      return;
    }
    runtime.failure = failureInfo({ id, reason: "exited", code, signal });
    if (!background) console.log(`\n${runtime.failure.text.split(". ")[0]}. Settings > System in the page can restart it.`);
  });
  state.status = "running";
  writeState(state);
  logEvent("running");

  const notes = [];
  if (profile.network === "anvil") notes.push(...anvilHelp(true, chosen.anvil.port));
  if (profile.uses.includes("chat") && currentModel().provider === "zkapi") {
    // The client ETHPS runs restarts itself while it waits for a deposit: its own notes below say where it stands.
    const problem = zkapiUrl() || zkapiAwaitsPassword() ? null : await zkapiClientsProblem(zkapiSettings());
    const local = settings["model.zkapi.fallback"] === "local";
    if (problem) notes.push(`\nWarning: the zkAPI client is not usable. ${problem}`, local ? "Until then the chat is answered by the local model, which can take a minute or more." : "Until then the chat shows an error.");
    const client = await clientStatus(chosen["zkapi-client"]?.port ?? settings["ports.zkapi_client"]);
    if (zkapiUrl() && !client.running) notes.push("\nzkAPI: the client is starting (its first start prepares its wallet). Settings > zkAPI shows when it is ready.");
    else if (client.installed && !client.passwordSaved) notes.push("\nzkAPI: enter the Sepolia access password in Settings > zkAPI (in the page) to start the zkAPI client.");
    else if (client.running && client.wallet && !client.wallet.funded && client.funding) {
      notes.push(`\nzkAPI: the client's deposit is not funded yet. Send Sepolia test ETH (never mainnet ETH) to ${client.funding.address}; Settings > zkAPI shows how much and when it is active.`);
    }
    // ethps start runs Ollama only for the local model: the stand-in's own server is set up by hand.
    if (local && !(await COMPONENTS.ollama.check()).ok) notes.push(`\nWarning: model.zkapi.fallback = "local", but Ollama is not running, so there is no stand-in. Start it (ollama serve), or set fallback = "none".`);
  }
  if (profile.network === "sepolia") notes.push("You need a little Sepolia test ETH in MetaMask: https://cloud.google.com/application/web3/faucet/ethereum/sepolia");
  if (background) {
    send({ type: "ready", url, notes });
    process.disconnect?.();
  } else {
    console.log(`\nETHPS is running at ${url}. Press Ctrl+C here, or run ./ethps stop, to stop it.`);
    for (const line of notes) console.log(line);
    // ETHPS_NO_BROWSER=1: print the address only (headless machines, tests).
    if (process.env.ETHPS_NO_BROWSER === "1" || !openUrl(url)) console.log(`Open ${url} in your browser.`);
  }
  await new Promise(() => {});
  return 0;
}

/** `ethps start` in the foreground. */
export const start = (profile) => runInstance(profile, { background: false });

const CLI = join(ROOT, "scripts", "ethps", "cli.mjs");

/** How `startBackground` tells a terminal what happens. */
const TERMINAL_REPORT = {
  progress: (text) => console.log(text),
  failed: (text, tail) => {
    console.log(`\n${text}`);
    if (tail.length) console.log("\nIts last lines (shown here only, never saved):");
    for (const line of tail) console.log(`  ${line}`);
  },
  ready: (url, notes, open) => {
    console.log(`\nETHPS is running in the background at ${url}. To stop it: ./ethps stop`);
    for (const line of notes) console.log(line);
    if (process.env.ETHPS_NO_BROWSER === "1" || !open(url)) console.log(`Open ${url} in your browser.`);
  },
};

/**
 * `ethps start --background`: launches a detached instance (`cli.mjs start --supervisor`), reports its
 * progress until every service is ready, opens the page and returns. The instance keeps running.
 * `report`: { progress(text), failed(text, tail), ready(url, notes, open) }, a terminal's by default.
 */
export async function startBackground(profile, { cli = CLI, open = openUrl, report = TERMINAL_REPORT } = {}) {
  const existing = await runningInstance();
  if (existing) return alreadyRunning(existing);
  const child = spawn(process.execPath, [cli, "start", "--supervisor"], {
    cwd: ROOT,
    detached: true,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    windowsHide: true,
  });
  return new Promise((resolveStart) => {
    let done = false;
    const finish = (code) => {
      if (done) return;
      done = true;
      if (child.connected) child.disconnect();
      child.unref();
      resolveStart(code);
    };
    child.on("message", (m) => {
      if (m?.type === "progress") report.progress(m.text);
      else if (m?.type === "failed") {
        report.failed(m.text, m.tail ?? []);
        finish(1);
      } else if (m?.type === "ready") {
        if (m.url) report.ready(m.url, m.notes ?? [], open);
        finish(0);
      }
    });
    child.on("error", () => {
      report.failed("ETHPS could not start in the background. Run ./ethps start in a terminal to see why.", []);
      finish(1);
    });
    child.on("exit", (code) => {
      if (!done) report.failed(`ETHPS stopped while starting (exit code ${code}). Run ./ethps start in a terminal to see why.`, []);
      finish(1);
    });
  });
}

/**
 * `ethps open`, what the ETHPS icon runs (#165): opens the page, starting ETHPS in the background first
 * when it isn't running. There is no terminal, so it speaks through desktop notifications and, when
 * something fails, a dialog with the reason (and the failed service's last lines, which are not saved).
 */
export async function openFromIcon(profile, { notify = desktopNotify, open = openUrl, running = runningInstance, env = undefined, show = null } = {}) {
  // With a proxy set up, the page opens in the private window (browser.mjs showPage).
  const showIt = show ?? ((url) => showPage(url, { open, notify, ...(env ? { env } : {}) }));
  const state = await running();
  if (state) {
    if (!(await showIt(state.url))) notify(`ETHPS is running. Open ${state.url} in your browser.`);
    return 0;
  }
  if (!profile) {
    notify("ETHPS is not set up on this computer yet. Run the ETHPS installer (or ./ethps setup) first.", "error");
    return 1;
  }
  if (!servicesFor(profile).length) {
    const clients = profile.uses.map((u) => USE_LABELS[u]).join(" and ");
    notify(`Nothing to open: ETHPS runs inside ${clients}. Ask it about your wallet there.`);
    return 0;
  }
  notify("Starting ETHPS… The page opens when it is ready, in about a minute.");
  return startBackground(profile, {
    open,
    report: {
      progress: () => {},
      failed: (text, tail) => notify([text, ...(tail.length ? ["", "Its last lines:", ...tail.slice(-8)] : [])].join("\n"), "error"),
      ready: (url) => {
        // Not awaited by startBackground; the pending dialog keeps this process alive until it is answered.
        void showIt(url).then((ok) => ok || notify(`ETHPS is running. Open ${url} in your browser.`));
      },
    },
  });
}

/* ------------------------------------------------------------------ stop and status */

/** `ethps stop`: stops the running instance (foreground or background) and what it started. */
export async function stopInstance() {
  const state = readState();
  if (!state) {
    console.log("ETHPS is not running.");
    return 0;
  }
  logEvent("stop-requested");
  const pid = state.supervisor.pid;
  if (supervisorAlive(state)) {
    console.log("Stopping ETHPS…");
    // The instance stops its services itself (SIGTERM, then SIGKILL after STOP_WAIT_MS). On Windows a
    // process can't be asked to stop, so its whole tree is ended at once.
    signalPid(pid, IS_WINDOWS ? "SIGKILL" : "SIGTERM");
    for (const until = Date.now() + STOP_WAIT_MS + 5000; processAlive(pid) && Date.now() < until; ) await sleep(200);
    if (processAlive(pid)) signalPid(pid, "SIGKILL");
  }
  await stopLeftovers(state);
  clearState(pid);
  console.log("ETHPS is stopped. Services it found already running (if any) were left alone.");
  return 0;
}

// Tor checks (#329, #511) live in tor.mjs, which the setup page uses too; exported here for older imports.
export { socksAnswers, TOR_PORTS } from "./tor.mjs";

/** The proxy in use, without a user name or password (shown on the page), or "". Exported for tests. */
export function shownProxy(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  try {
    const u = new URL(value);
    return `${u.protocol}//${u.hostname}${u.port ? `:${u.port}` : ""}`;
  } catch {
    return "set (not shown)";
  }
}

/** `ethps status`: whether ETHPS runs, and each service's port and health. Exit code 0 only when all is well. */
export async function status() {
  const state = readState();
  if (!state) {
    console.log("ETHPS is not running. Start it with ./ethps start.");
    return 1;
  }
  const alive = supervisorAlive(state);
  const since = new Date(state.supervisor.startedAt).toLocaleString();
  if (alive) console.log(`ETHPS is ${state.status === "running" ? "running" : "starting"} at ${state.url} (${state.supervisor.mode}, since ${since}, network ${state.network}).`);
  else console.log(`ETHPS stopped unexpectedly (it was started ${since}). What is still answering:`);
  const defs = serviceDefs();
  let bad = alive ? 0 : 1;
  for (const [id, s] of Object.entries(state.services ?? {})) {
    const def = defs[id];
    if (!def) continue;
    const healthy = await def.isOurs(s.port);
    if (!healthy && alive) bad++;
    const who = s.reused ? "already running, left alone by ./ethps stop" : s.pid ? `PID ${s.pid}` : "not started yet";
    console.log(`  ${tick(healthy)} ${def.name.padEnd(16)} port ${String(s.port).padEnd(6)} ${healthy ? "answering" : "not answering"}  (${who})`);
  }
  if (!alive) console.log("Run ./ethps stop to clean up, then ./ethps start.");
  else if (bad) console.log("Something is not answering. ./ethps stop, then ./ethps start; ./ethps doctor checks the setup.");
  return bad ? 1 : 0;
}

/**
 * After a setting changed: restarts a background instance with `profile`, so it takes effect. A foreground
 * one runs in another terminal, which only the user can restart.
 */
export async function restartIfRunning(profile) {
  const state = readState();
  if (!state || !supervisorAlive(state)) {
    console.log("It takes effect the next time ETHPS starts.");
    return 0;
  }
  if (state.supervisor.mode === "foreground") {
    console.log("ETHPS is running in another terminal: press Ctrl+C there, then run ./ethps start again to use it.");
    return 0;
  }
  console.log("\nRestarting ETHPS so it takes effect…");
  await stopInstance();
  return startBackground(profile);
}
