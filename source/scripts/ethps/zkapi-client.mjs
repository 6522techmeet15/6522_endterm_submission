/* global process, console, URL, fetch, AbortSignal, setTimeout, clearTimeout */
/**
 * The zkAPI client ETHPS installs and runs itself for the zkapi model on Sepolia: `./ethps setup` downloads it,
 * `./ethps start` runs it as one of its services, and Settings > System shows its deposit (zkapi.md, "The client
 * ETHPS runs").
 *
 *   bundle    zkapi-clientd, its wallet companion and Sepolia's proving setup, about 46 MB, from this repository's
 *             release named in zkapi-bundle.json (scripts/zkapi-local/bundle.sh makes it) into
 *             <ETHPS home>/zkapi/<tag>/. Every file is checked against the hashes there, at install and at
 *             each start.
 *   password  Sepolia's shared access password, which the user pastes once. Kept owner-only in the data
 *             folder and handed to the client as a file (OA_ZKAPI_TESTNET_PASSWORD_FILE), never on a command line.
 *   profile   the client's own folder (its wallet, keys and settings), in the data folder. Made without a
 *             terminal on the first start; its deposit is then paid from what the user sends to its address:
 *             `serve` opens the deposit by itself once enough Sepolia ETH arrives.
 *
 * Run as a program (`node zkapi-client.mjs serve <port>`) it is the service `ethps start` supervises.
 * Sepolia test ETH only: the bundle has no mainnet deployment.
 */
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DATA_DIR, ethpsHome, readMarker, sha256File } from "../../packages/shared/config/install.mjs";
import { readEnv } from "./config.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const ROOT = join(HERE, "..", "..");
export const PIN = JSON.parse(readFileSync(join(HERE, "zkapi-bundle.json"), "utf8"));
/** The deposit setup asks for, in US dollars of Sepolia test ETH (network fees are extra). */
export const DEPOSIT_USD = "5";
/** A local bundle file to install instead of the release (for building and testing a new one). */
export const BUNDLE_ENV = "ETHPS_ZKAPI_BUNDLE";
/**
 * How long the client keeps one paid key for later requests, in seconds: the client's maximum. Making and proving a
 * new key takes 25–40 s on Sepolia (#506), so a short window makes most messages after a pause wait for one. The
 * client connects directly (no Tor), where every request already shows this computer's address, so a longer window
 * links nothing new (zkapi.md, "Key reuse and Tor").
 */
export const KEY_REUSE_S = 300;

/** "linux-x64" and so on: the key of this computer's bundle in zkapi-bundle.json, or null when there is none. */
export function platformKey(platform = process.platform, arch = process.arch) {
  const key = `${platform === "win32" ? "windows" : platform}-${arch}`;
  return PIN.platforms[key] ? key : null;
}
export const supported = (platform, arch) => platformKey(platform, arch) !== null;
const PLATFORM_NAMES = { "linux-x64": "Linux x86-64", "darwin-arm64": "macOS (Apple Silicon)", "darwin-x64": "macOS (Intel)" };
/** The computers ETHPS has a client for, in words ("Linux x86-64, macOS (Apple Silicon)"). */
export const builtFor = () => Object.keys(PIN.platforms).map((k) => PLATFORM_NAMES[k] ?? k).join(", ");
export const UNSUPPORTED = `ETHPS has a zkAPI client for ${builtFor()} only so far. On this computer, choose another model, or run a zkAPI client yourself and set [model.zkapi] base_url to it.`;
/** zkAPI is not offered on Windows (#580): ETHPS has no client for it there. */
export const onWindows = (platform = process.platform) => platform === "win32";
export const NOT_ON_WINDOWS = "zkAPI is not supported on Windows. Choose another model.";

export const bundleDir = (env = process.env) => join(ethpsHome(env), "zkapi", PIN.tag);
/** Everything the client keeps in the data folder: its profile and the password. */
export const clientHome = (data = DATA_DIR) => join(data, ".ethps-local", "zkapi-client");
export const profileDir = (data) => join(clientHome(data), "profile");
export const passwordFile = (data) => join(clientHome(data), "sepolia-password");

/** Files of this computer's bundle that are missing or changed in `dir`: [{ file, problem }]. */
export function bundleProblems(dir = bundleDir(), key = platformKey()) {
  if (!key) return [{ file: "", problem: "unsupported" }];
  const problems = [];
  for (const [file, expected] of Object.entries(PIN.platforms[key].files)) {
    const path = join(dir, ...file.split("/"));
    if (!existsSync(path)) problems.push({ file, problem: "missing" });
    else if (sha256File(path) !== expected) problems.push({ file, problem: "changed" });
  }
  return problems;
}
export const bundleInstalled = (dir) => bundleProblems(dir).length === 0;

export function passwordSaved(data) {
  try {
    return statSync(passwordFile(data)).size > 0;
  } catch {
    return false;
  }
}

/** Why a pasted password cannot be saved, or "". It is never logged or shown. */
export function passwordProblem(password) {
  if (typeof password !== "string" || !password.trim()) return "Paste the zkAPI Sepolia access password.";
  if (password.length > 200 || /[\r\n]/.test(password)) return "That password can't be right: paste it again, on one line.";
  return "";
}

/** Saves the password owner-only (the folder too). */
export function savePassword(password, data) {
  const problem = passwordProblem(password);
  if (problem) throw new Error(problem);
  mkdirSync(clientHome(data), { recursive: true, mode: 0o700 });
  chmodSync(clientHome(data), 0o700);
  const file = passwordFile(data);
  writeFileSync(file, password.trim(), { mode: 0o600 });
  chmodSync(file, 0o600);
}

/** Bundle installed and password saved: `ethps start` runs the client (plan.mjs servicesFor). */
export const clientReady = (data, dir) => supported() && passwordSaved(data) && bundleInstalled(dir);

/** "owner/repo" of this code's releases: a download names it; a clone reads its origin remote. */
async function repository(root = ROOT) {
  const named = readMarker(root)?.repository;
  if (named) return named;
  const { capture } = await import("./system.mjs");
  const url = capture("git", ["-C", root, "remote", "get-url", "origin"]).stdout ?? "";
  return /github\.com[:/]([^/\s]+\/[^/\s]+?)(\.git)?$/.exec(url.trim())?.[1] ?? "";
}

/**
 * Downloads this computer's bundle from the release (or takes ETHPS_ZKAPI_BUNDLE), checks every file and puts it
 * in place. Resolves to { ok, text }.
 */
export async function installBundle({ env = process.env, gh, extract } = {}) {
  const key = platformKey();
  if (!key) return { ok: false, text: UNSUPPORTED };
  const final = bundleDir(env);
  if (bundleInstalled(final)) return { ok: true, text: `Already in ${final}.` };
  const release = await import("./release.mjs");
  gh ??= release.ghCli;
  extract ??= release.unpack;
  const { asset } = PIN.platforms[key];
  const tmp = mkdtempSync(join(tmpdir(), "ethps-zkapi-"));
  const partial = `${final}.partial-${process.pid}`;
  try {
    let archive = env[BUNDLE_ENV];
    if (!archive) {
      const repo = await repository();
      const auth = await gh(["auth", "status"]);
      if (!auth?.ok || !repo) {
        const why = !repo ? "this copy does not know its repository" : auth === null ? "gh (GitHub's command-line tool) is not installed" : "gh is not logged in";
        return { ok: false, text: `The zkAPI client (about 23 MB) comes from the repository's release ${PIN.tag}, and ${why}. Install gh from https://cli.github.com and run gh auth login, then retry.` };
      }
      const got = await gh(["release", "download", PIN.tag, "--repo", repo, "--pattern", asset, "--dir", tmp]);
      if (!got?.ok) return { ok: false, text: `The zkAPI client could not be downloaded from the release ${PIN.tag} of ${repo} (no network, no access, or the release is missing). Retry.` };
      archive = join(tmp, asset);
    }
    rmSync(partial, { recursive: true, force: true });
    mkdirSync(partial, { recursive: true });
    if (!(await extract(archive, partial))) return { ok: false, text: "The zkAPI client's download could not be unpacked. Retry." };
    const problems = bundleProblems(partial, key);
    if (problems.length) return { ok: false, text: `The downloaded zkAPI client does not match the hashes ETHPS pins (${problems[0].file}), so it was not used. Retry.` };
    for (const exe of ["zkapi-clientd", "zkapi-walletd"]) chmodSync(join(partial, exe), 0o755);
    rmSync(final, { recursive: true, force: true });
    mkdirSync(join(final, ".."), { recursive: true });
    renameSync(partial, final);
    return { ok: true, text: `Installed in ${final}.` };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(partial, { recursive: true, force: true });
  }
}

/** The client's saved settings (config.json, which holds its local credentials), or null. */
export function clientConfig(data) {
  try {
    return JSON.parse(readFileSync(join(profileDir(data), "config.json"), "utf8"));
  } catch {
    return null;
  }
}

async function getJson(url, headers, timeoutMs = 8000) {
  try {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

/**
 * GET /admin/funding/address reads the chain and can take half a minute (12-28 s seen on a Mac), longer than a
 * status may wait: Settings asks every few seconds. With `keep` (the control server, which lives on), one request
 * per port runs at a time for up to FUNDING_TIMEOUT_MS, a status waits FUNDING_WAIT_MS for it, and an unfinished one
 * gives the last answer, or `loading` before the first one. Without `keep` (a command that exits), it waits as before.
 */
const FUNDING_WAIT_MS = 3000;
const FUNDING_TIMEOUT_MS = 60_000;
const fundingAnswers = new Map();

async function fundingAddress(port, headers, keep, waitMs = FUNDING_WAIT_MS) {
  const url = `http://127.0.0.1:${port}/admin/funding/address`;
  if (!keep) return { funding: await getJson(url, headers), loading: false };
  let entry = fundingAnswers.get(port);
  if (!entry) fundingAnswers.set(port, (entry = { value: null, pending: null }));
  if (!entry.pending) {
    const asked = entry;
    asked.pending = getJson(url, headers, FUNDING_TIMEOUT_MS).then((answer) => {
      if (answer) asked.value = answer;
      asked.pending = null;
      return answer;
    });
  }
  let timer;
  const waited = new Promise((resolve) => (timer = setTimeout(resolve, waitMs, undefined)));
  const answer = await Promise.race([entry.pending, waited]);
  clearTimeout(timer);
  return answer === undefined ? { funding: entry.value, loading: !entry.value } : { funding: answer ?? entry.value, loading: false };
}

/** Phases in which the deposit is not sent yet, and `serve` waits for enough ETH at the funding address. */
const WAITING_FUNDS = new Set(["ready", "waiting_funds"]);
const WEI = /^\d{1,40}$/;

/**
 * What Settings > System shows (never a credential): whether the client is installed and has its password,
 * whether it answers on `port`, its funding address and phase, and the private balance once funded.
 * Amounts: wei for the funding address, gwei (the deposit's unit) for the deposit and the balance.
 * While the deposit waits for ETH, the funding also carries the client's own quote for it (#508): `sendWei` the ETH
 * still to send for the deposit and its network fee at the client's fee ceiling, and `enough` whether what arrived
 * already covers both (the client then sends the deposit by itself). Both null without a quote.
 * `fundingLoading`: the client has not given its funding address yet (only with `keep`, see fundingAddress).
 */
export async function clientStatus(port, { data, dir, keep = false, fundingWaitMs = FUNDING_WAIT_MS } = {}) {
  const base = { supported: supported(), installed: supported() && bundleInstalled(dir), passwordSaved: passwordSaved(data), running: false, port, funding: null, fundingLoading: false, wallet: null, withdrawal: null };
  const config = clientConfig(data);
  const health = await getJson(`http://127.0.0.1:${port}/healthz`, {});
  if (!config || health?.status !== "ok") return base;
  let management = "";
  try {
    management = readFileSync(join(profileDir(data), "management-token"), "utf8").trim();
  } catch {
    // Not made yet.
  }
  const adminHeaders = { Authorization: `Bearer ${config.api_key ?? ""}`, "X-OA-Management-Token": management };
  const [{ funding, loading }, wallet] = await Promise.all([
    management ? fundingAddress(port, adminHeaders, keep, fundingWaitMs) : { funding: null, loading: false },
    config.zkapi?.client_url ? getJson(`${config.zkapi.client_url.replace(/\/+$/, "")}/wallet/status`, { Authorization: `Bearer ${config.zkapi.bridge_token ?? ""}` }) : null,
  ]);
  const str = (v) => (v === undefined || v === null ? null : String(v));
  // `serve` asks for a new deposit quote every few seconds while it waits, and the client keeps the latest.
  const quote = funding && WAITING_FUNDS.has(funding.phase) ? await getJson(`http://127.0.0.1:${port}/admin/funding/quote`, adminHeaders) : null;
  const quoted = quote?.kind === "deposit" && WEI.test(quote.recommended_top_up_wei ?? "") && WEI.test(quote.shortfall_wei ?? "");
  return {
    ...base,
    running: true,
    fundingLoading: loading,
    funding: funding && /^0x[0-9a-fA-F]{40}$/.test(funding.address ?? "")
      ? {
          phase: String(funding.phase ?? ""),
          address: funding.address,
          chainId: Number(funding.chain_id) || 0,
          ethBalanceWei: str(funding.eth_balance),
          depositGwei: str(funding.amount),
          message: String(funding.message ?? "").slice(0, 300),
          sendWei: quoted ? quote.recommended_top_up_wei : null,
          enough: quoted ? quote.shortfall_wei === "0" : null,
        }
      : null,
    wallet: wallet ? { funded: Boolean(wallet.has_note), balanceGwei: str(wallet.note?.current_balance), pendingSettlement: Boolean(wallet.pending_request) } : null,
    // With an open deposit: whether a withdrawal of it is reserved or under way (cached, see withdrawalStatus).
    withdrawal: wallet?.has_note ? await withdrawalStatus(port, { data }) : null,
  };
}

/* ------------------------------------------------------------------ withdrawing */

/**
 * The client's wallet-management API (`/admin/...`), with the profile's local credentials. Resolves to
 * { ok, json } or { ok: false, text } (the client's own error message, which names no secret).
 */
async function admin(port, method, path, body, { data, timeoutMs = 90_000 } = {}) {
  const config = clientConfig(data);
  let management = "";
  try {
    management = readFileSync(join(profileDir(data), "management-token"), "utf8").trim();
  } catch {
    // Not made yet: the client answers 401.
  }
  if (!config || !management) return { ok: false, text: "The zkAPI client has no wallet yet. Wait for it to start." };
  try {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { Authorization: `Bearer ${config.api_key ?? ""}`, "X-OA-Management-Token": management, "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = await r.json().catch(() => ({}));
    if (r.ok) return { ok: true, json };
    const error = json?.error;
    const text = typeof error === "string" ? error : typeof error?.message === "string" ? error.message : `The zkAPI client answered ${r.status}.`;
    return { ok: false, text: text.slice(0, 400), code: typeof error?.code === "string" ? error.code : json?.code };
  } catch {
    return { ok: false, text: "The zkAPI client did not answer. Check that it runs (Settings > zkAPI), then try again." };
  }
}

const str = (v) => (v === undefined || v === null || v === "" ? null : String(v));
export const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** A withdrawal's state for the page: amounts in wei, or gwei for the private balance (the deposit's unit). */
function withdrawalSummary(w) {
  return {
    phase: String(w.phase ?? ""),
    noteId: Number(w.note_id) || 0,
    privateGwei: str(w.private_balance),
    destination: ADDRESS.test(w.destination ?? "") ? w.destination : null,
    message: String(w.message ?? "").slice(0, 400),
    receivedWei: str(w.received_wei),
    maxFeeWei: str(w.authorized_max_fee_wei),
    minReceivedWei: str(w.authorized_min_net_payout_wei),
    // A sponsored operation's hash is not a transaction on Etherscan: only a transaction's is shown.
    transaction: /^0x[0-9a-fA-F]{64}$/.test(w.transaction_hash ?? "") ? w.transaction_hash : null,
  };
}

let withdrawalCache = { at: 0, port: 0, value: null };
/**
 * The deposit's withdrawal state (GET /admin/withdrawal reads the chain, about half a second): cached for 30 s
 * unless `fresh`, since Settings asks every few seconds.
 */
export async function withdrawalStatus(port, { data, fresh = false } = {}) {
  if (!fresh && withdrawalCache.port === port && Date.now() - withdrawalCache.at < 30_000) return withdrawalCache.value;
  const r = await admin(port, "GET", "/admin/withdrawal", null, { data, timeoutMs: 20_000 });
  const value = r.ok ? withdrawalSummary(r.json) : null;
  withdrawalCache = { at: Date.now(), port, value };
  return value;
}

/** A paid key is settled only once the client stops using it, up to KEY_REUSE_S after it was bought. */
const SETTLING = "The last chat messages' cost is still being settled. Try again in a few minutes.";
/** Phases in which nothing has been reserved yet, so a new quote may be asked for. */
const QUOTABLE = new Set(["ready", "quoted", "waiting_settlement", "gasless_refused", "op_reverted", "reverted"]);

/**
 * Quotes withdrawing the whole private balance to `destination`, its fee paid from the payout. A quote reserves the
 * balance for this withdrawal (the client's chat stops using it). Resolves to { ok, quote } or { ok: false, text }.
 */
export async function quoteWithdrawal(port, destination, { data } = {}) {
  if (!ADDRESS.test(destination ?? "")) return { ok: false, text: "Enter an Ethereum address (0x and 40 hexadecimal characters)." };
  const state = await withdrawalStatus(port, { data, fresh: true });
  if (!state) return { ok: false, text: "The zkAPI client did not say where its deposit stands. Try again in a moment." };
  if (state.phase === "no_note" || state.phase === "complete") return { ok: false, text: "There is no open deposit to withdraw." };
  if (state.phase === "waiting_settlement") return { ok: false, text: SETTLING };
  if (!QUOTABLE.has(state.phase)) return { ok: false, text: `A withdrawal is already under way (${state.phase}): ${state.message}` };
  const r = await admin(port, "POST", "/admin/withdrawal/quote", { destination, note_id: state.noteId }, { data });
  withdrawalCache.at = 0;
  if (!r.ok) {
    return { ok: false, text: r.code === "waiting_settlement" || /settle/i.test(r.text) ? SETTLING : r.text };
  }
  const q = r.json;
  if (!q?.id || Number(q.note_id) !== state.noteId || String(q.destination ?? "").toLowerCase() !== destination.toLowerCase()) {
    return { ok: false, text: "The zkAPI client's quote did not match this deposit and address, so it was not used. Try again." };
  }
  return {
    ok: true,
    quote: {
      id: String(q.id),
      noteId: state.noteId,
      destination,
      payoutWei: str(q.payout_wei) ?? (q.amount ? `${q.amount}000000000` : null),
      estimatedFeeWei: str(q.estimated_fee_wei) ?? str(q.expected_fee_wei),
      maxFeeWei: str(q.max_total_fee_wei),
      minReceivedWei: str(q.min_net_payout_wei),
      expiresAt: Number(q.expires_at) || 0,
      warnings: Array.isArray(q.warnings) ? q.warnings.map((w) => String(w).slice(0, 300)).slice(0, 5) : [],
    },
  };
}

const DONE = new Set(["complete"]);
const STOPPED = new Set(["reverted", "op_reverted", "recovery_required", "waiting_funds"]);

/**
 * Approves a quote, then follows the withdrawal as the client's own `withdraw` command does: asks again every
 * 5 s (each ask lets the client take the next step) until it completes or stops. `onState(summary)` gets every
 * change. Resolves to { ok, state, text }.
 */
export async function approveWithdrawal(port, quote, { data, onState = () => {}, stopped = () => false, waitMs = 5_000 } = {}) {
  let r = await admin(port, "POST", "/admin/withdrawal/approve", { quote_id: quote.id }, { data });
  if (!r.ok) return { ok: false, text: r.code === "quote_changed" ? "The quote expired or changed, and nothing was approved. Get a new quote." : r.text };
  for (let i = 0; i < 720 && !stopped(); i++) {
    const state = withdrawalSummary(r.json);
    onState(state);
    if (state.noteId && state.noteId !== quote.noteId) return { ok: false, state, text: "The client switched to another deposit while withdrawing. Check Settings > zkAPI." };
    if (DONE.has(state.phase)) {
      withdrawalCache.at = 0;
      return { ok: true, state, text: "Withdrawn." };
    }
    if (STOPPED.has(state.phase) || (state.phase === "gasless_refused" && r.json.gasless_retryable === false)) return { ok: false, state, text: state.message };
    await new Promise((resolveWait) => setTimeout(resolveWait, waitMs));
    r = await admin(port, "POST", "/admin/withdrawal", { destination: quote.destination, note_id: quote.noteId }, { data });
    if (!r.ok) return { ok: false, text: r.text };
  }
  return { ok: false, text: "The withdrawal is still going on. The zkAPI client keeps following it; Settings > zkAPI shows where it stands." };
}

/* ------------------------------------------------------------------ the service */

// eslint-disable-next-line no-control-regex -- the client colours its QR code with ANSI escapes
const ANSI = /\x1b\[[0-9;]*m/g;
/** A QR code row or an empty line: left out of what the terminal and Settings show (the page draws its own). */
export const noise = (line) => !line.replace(ANSI, "").replace(/[\s█▀▄]/g, "");

function relay(stream, onLine) {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) onLine(line);
  });
  stream.on("end", () => buffer && onLine(buffer));
}

function say(line) {
  if (noise(line)) return;
  const text = line.replace(ANSI, "");
  console.log(text);
  const log = process.env.ZKAPI_CLIENT_LOG; // app.debug only (start.mjs)
  if (log) {
    try {
      appendFileSync(log, `${new Date().toISOString()} ${text}\n`, { mode: 0o600 });
    } catch {
      // The log is a convenience.
    }
  }
}

/** Runs the client with this profile; resolves to its exit code. `stopOn(line)` true sends it SIGINT. */
function runClient(args, { stopOn = () => false, onChild = () => {} } = {}) {
  const child = spawn(join(bundleDir(), "zkapi-clientd"), ["--config-dir", profileDir(), ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, OA_ZKAPI_TESTNET_PASSWORD_FILE: passwordFile() },
  });
  onChild(child);
  let stopping = false;
  const onLine = (line) => {
    say(line);
    if (!stopping && stopOn(line)) {
      stopping = true;
      child.kill("SIGINT");
      setTimeout(() => child.exitCode === null && child.kill("SIGKILL"), 15_000).unref();
    }
  };
  relay(child.stdout, onLine);
  relay(child.stderr, onLine);
  return new Promise((resolveRun) => {
    child.on("error", () => resolveRun(127));
    child.on("exit", (code) => resolveRun(stopping ? 0 : (code ?? 1)));
  });
}

/**
 * The client's --relay-url for ETHPS's proxy (LLM_PROXY_URL, #511): Tor on this computer (socks5h:// at a loopback
 * address) becomes tor://IP:PORT, which the client uses with a separate Tor circuit per conversation. Anything else
 * (no proxy, an HTTP proxy, a proxy on another machine) is "": the client connects directly, as before.
 */
export function relayUrl(proxy = { ...readEnv(), ...process.env }.LLM_PROXY_URL) {
  let url;
  try {
    url = new URL(String(proxy ?? "").trim());
  } catch {
    return "";
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (url.protocol !== "socks5h:" || !url.port || !["127.0.0.1", "localhost", "::1"].includes(host)) return "";
  return `tor://${host === "::1" ? "[::1]" : host}:${url.port}`;
}

/**
 * The first start makes the client's profile without a terminal: `config --setup` with every answer given. It
 * prepares the wallet and then waits for funds, which `serve` does as well, so it is stopped (its progress is
 * kept) once it shows the funding address. Later starts only make the saved settings match this start.
 */
async function prepareProfile(port, watch = () => false) {
  const dir = bundleDir();
  const relay = relayUrl();
  const listen = `127.0.0.1:${port}`;
  const binary = join(dir, "zkapi-walletd");
  const setup = join(dir, "setup");
  const settings = ["--listen", listen, "--zkapi-binary", binary, "--proof-setup-dir", setup, "--key-reuse-window-seconds", String(KEY_REUSE_S), "--relay-url", relay];
  const config = clientConfig();
  if (!config || !existsSync(join(profileDir(), "management-token"))) {
    mkdirSync(profileDir(), { recursive: true, mode: 0o700 });
    say("zkAPI: preparing the client's wallet (first start)…");
    await runClient(["config", "--setup", "--network", PIN.network, ...settings, "--web-search=false", "--usd", DEPOSIT_USD], {
      stopOn: (line) => watch(line) || /^(Send at least|To:|No open private note)/.test(line.replace(ANSI, "").trim()),
    });
    return existsSync(join(profileDir(), "config.json")) && existsSync(join(profileDir(), "management-token"));
  }
  // A profile made by an older ETHPS (a 60 s window, #506) or for another port or bundle is brought up to date.
  const same = config.listen === listen && config.zkapi?.binary === binary && config.zkapi?.proof_setup_dir === setup && config.key_reuse_window_seconds === KEY_REUSE_S && (config.relay_url ?? "") === relay;
  return same || (await runClient(["config", ...settings], { stopOn: watch })) === 0;
}

const fail = (text, code) => {
  say(text);
  return code;
};
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
/** The zkAPI server refused the saved password: starting again cannot help. */
const PASSWORD_REFUSED = /rejected the configured password|password is (wrong|invalid|incorrect)/i;

async function serveMain(port) {
  // error-message-ok: only reached when the module is run by hand without a port; ethps start always gives one
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return fail("The zkAPI client was started without a port, so it did not start. Start it with ./ethps start, which gives it one.", 2);
  if (!supported()) return fail(UNSUPPORTED, 2);
  const problems = bundleProblems();
  if (problems.length) return fail(`zkAPI: the client in ${bundleDir()} is ${problems[0].problem === "missing" ? "not installed" : "changed"} (${problems[0].file}). Run ./ethps setup again.`, 2);
  if (!passwordSaved()) return fail("zkAPI: the Sepolia access password is not saved. Enter it in Settings > zkAPI, or run ./ethps setup again.", 2);
  let child = null;
  let stopping = false;
  let refused = false;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => {
      stopping = true;
      if (child?.exitCode === null) child.kill(signal === "SIGHUP" ? "SIGTERM" : signal);
      else process.exit(0);
    });
  }
  // `serve` stops when a read from Sepolia's public RPC fails (its fee readings disagree now and then) while it
  // waits for a deposit: it is started again, waiting longer each time, up to a minute.
  for (let wait = 5_000; !stopping; wait = Math.min(wait * 2, 60_000)) {
    const started = Date.now();
    const watch = (line) => {
      if (PASSWORD_REFUSED.test(line)) refused = true;
      return false;
    };
    if (!(await prepareProfile(port, watch))) {
      if (refused) return fail("zkAPI: Sepolia refused the saved access password. Enter the right one in Settings > zkAPI.", 3);
      say(`zkAPI: the client's wallet could not be prepared (see the lines above); trying again in ${wait / 1000} s.`);
    } else {
      const code = await runClient(["serve"], { onChild: (c) => (child = c), stopOn: watch });
      if (stopping) return 0;
      if (refused) return fail("zkAPI: Sepolia refused the saved access password. Enter the right one in Settings > zkAPI.", 3);
      if (Date.now() - started > 10 * 60_000) wait = 5_000; // it ran for a while: a new problem
      say(`zkAPI: the client stopped (exit ${code}); starting it again in ${wait / 1000} s.`);
    }
    await sleep(wait);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, port] = process.argv.slice(2);
  if (cmd !== "serve") {
    console.error("Usage: node scripts/ethps/zkapi-client.mjs serve <port>");
    process.exit(2);
  }
  serveMain(Number(port)).then((code) => process.exit(code));
}
