/* global process, console, fetch, AbortSignal, setTimeout, URL */
/**
 * Everything `ethps setup` can check and install. Each component:
 *
 *   label    shown in the plan
 *   check()  { ok, detail } — never changes anything
 *   install(ctx) → true when done. Asks before anything that needs admin rights or a big download.
 *   manual   what to do by hand when it cannot be installed automatically
 *   downloadMb  about how much it downloads, shown before Install (#326); none when it downloads little
 *
 * Downloads come from each tool's official installer, pinned where the installer allows it.
 */
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { checkInstall, DATA_DIR, ethpsHome, fileHashes, readMarker } from "../../packages/shared/config/install.mjs";
import {
  API_KEY_ENV,
  DEFAULT_LOCAL_MODEL,
  DEFAULT_OPENROUTER_MODEL,
  isOpenAiModel,
  projectPort,
  projectSettings,
  readChoice,
  readEnv,
  TOKEN_PAIRS,
  tokenValues,
  writeChoices,
  writeEnv,
} from "./config.mjs";
import { claudeDesktopConfig } from "./desktop-config.mjs";
import { currentInstall, denyRules, installCopy, installId, isDownload, isInstalledCopy, pluginDir, pluginFiles, sourceFiles, withDenyRules, writePlugin } from "./install.mjs";
import { DOWNLOAD_URL, findMetaMask } from "./metamask.mjs";
import { downloadModels, externalModels, modelProblems, modelsDir } from "./models.mjs";
import { componentsFor, needsChatServer } from "./plan.mjs";
import { askSecret, capture, confirm, COREPACK_ENV, systemCaEnv, ensureCorepack, pnpmCommand, IS_MAC, IS_WINDOWS, openUrl, quoted, ROOT, run, stopRunning, versionOf, which } from "./system.mjs";
import { modelDirOf, ollamaModelDirs, serveEnvFor } from "./local-models.mjs";
import { canInstallFoundry, canInstallOllama, canInstallUv, FOUNDRY_VERSION, installFoundry, installOllama, installUv, OLLAMA_VERSION, UV_VERSION } from "./tools.mjs";
import { checkZkapiClients } from "./zkapi.mjs";
import {
  bundleDir as zkapiBundleDir,
  bundleInstalled as zkapiBundleInstalled,
  installBundle as installZkapiBundle,
  passwordProblem as zkapiPasswordProblem,
  passwordSaved as zkapiPasswordSaved,
  savePassword as saveZkapiPassword,
  supported as zkapiClientSupported,
  UNSUPPORTED as ZKAPI_UNSUPPORTED,
} from "./zkapi-client.mjs";

const NODE_MIN = [22, 14]; // 22.14 ships Corepack 0.31, the first that can still check pnpm downloads
/**
 * The oldest macOS the chat server runs on: onnxruntime's macOS wheels (packages/agent and the document reader's
 * uv.lock) and Ollama both need 14 (Sonoma). Keep scripts/release/installers/macos/Info.plist the same.
 */
export const MACOS_MIN = 14;

/** This Mac's version as numbers ([15, 1]), or null on another system or when sw_vers can't be read. */
export function macosVersion(platform = process.platform, read = () => capture("sw_vers", ["-productVersion"]).stdout) {
  if (platform !== "darwin") return null;
  const nums = String(read() ?? "").split(".").map(Number);
  return nums.length && Number.isInteger(nums[0]) && nums[0] > 0 ? nums.filter(Number.isInteger) : null;
}
const AGENT_DIR = join(ROOT, "packages", "agent");
const READER_DIR = join(ROOT, "packages", "security", "document_reader");
/** Corepack asks before downloading pnpm; ETHPS has already asked. */

/** `uv sync` here: without the test packages in an installed copy, which is how the copy was installed (#330). */
const UV_SYNC = isInstalledCopy(ROOT) ? ["sync", "--locked", "--no-dev"] : ["sync", "--locked"];

/** How long `ollama pull` may print nothing before it counts as stalled (it prints progress all the time). */
const PULL_IDLE_MS = 5 * 60_000;
/** Tries for a step that downloads (`network: true`), and the wait before each new one. */
const NETWORK_TRIES = 3;
const RETRY_WAIT_MS = 5000;
/** Added to a downloading step's fix text: most of its failures are a dropped or slow connection. */
// Some campus and office networks block GitHub's download server (release-assets.githubusercontent.com)
// while github.com still opens, so Foundry, Ollama and other release downloads fail there.
const INTERNET =
  "Check your internet connection. Some campus and office networks block GitHub's downloads even though github.com opens: if this keeps failing, try another network, such as a phone hotspot. ";

/**
 * True when the folder's Python environment matches its lock file exactly. A `.venv` folder alone proves
 * nothing: uv makes it before downloading anything, so an interrupted `uv sync` leaves one behind (#324).
 */
const pythonSynced = (dir) => existsSync(join(dir, ".venv")) && capture("uv", [...UV_SYNC, "--check"], { cwd: dir, shell: false }).ok;

/** ETHPS's own folder: installed versions, the Claude Code plugin (install.mjs). */
const HOME = ethpsHome();
const PLUGIN_ID = "helloworld@helloworld";

/** The code MCP clients run: this copy when it is an installed one, else the copy installed from this clone or download. */
export function installedRoot() {
  return isInstalledCopy(ROOT) ? ROOT : (currentInstall(HOME)?.path ?? null);
}

const installedServer = () => {
  const root = installedRoot();
  return root && posixPath(join(root, "apps", "mcp", "server.ts"));
};

/** The version this folder installs: a download's own (its tag), else package.json's. */
const packageVersion = (root = ROOT) => readMarker(root)?.version ?? JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;

/**
 * True when the installed copy at `path` has what this profile runs: a copy installed for Claude Desktop on
 * Anvil has no Python, which it needs once the profile reads through the chat server (#466).
 */
const copyHasDeps = (path, profile) => !needsChatServer(profile) || existsSync(join(path, "packages", "agent", ".venv"));

/** Installs the installed copy's packages: JavaScript always, Python when it runs the chat server (needsChatServer). */
async function installCopyDeps(path, ctx) {
  const profile = ctx.profile;
  // --ignore-scripts: the root `prepare` script runs git, and the copy is not a clone.
  // --prod: what the servers and the page run is in "dependencies"; the test and lint tools are not needed here.
  if (!(await pnpmInstall(["--frozen-lockfile", "--prod", "--ignore-scripts"], path, ctx))) return false;
  if (!needsChatServer(profile)) return true;
  // --no-dev: nobody runs the tests in the installed copy (#330).
  if (!(await withSystemCaRetry((env) => run("uv", ["sync", "--locked", "--no-dev"], { cwd: join(path, "packages", "agent"), shell: false, env })))) return false;
  if (!profile.uses.includes("chat") || !profile.documents) return true;
  const reader = join(path, "packages", "security", "document_reader");
  if (!(await withSystemCaRetry((env) => run("uv", ["sync", "--locked", "--no-dev"], { cwd: reader, shell: false, env })))) return false;
  return installWasmRuntime(reader); // a new version may pin a new runtime
}

/**
 * The CPython WebAssembly runtime the reader parses web pages in (#106), and the OCR data it reads
 * pictures with (#171). Without the runtime the reader refuses every link; without the data pictures
 * stay unread. The script downloads both into fixed folders the reader looks in and checks them against
 * the hashes pinned in reader/wasm.py and reader/documents/ocr.py; with good copies there it downloads nothing.
 */
// --no-sync: a plain `uv run` syncs first with the dev group, which put the test packages back into an
// environment `uv sync --no-dev` had just set up, so the next `--no-dev --check` called it out of date.
const WASM_SCRIPT = ["run", "--no-sync", "python", join("scripts", "install_wasm_runtime.py")];
const wasmRuntimeInstalled = (readerDir) => capture("uv", [...WASM_SCRIPT, "--check"], { cwd: readerDir, shell: false }).ok;
const installWasmRuntime = async (readerDir) =>
  (await run("uv", WASM_SCRIPT, { cwd: readerDir, shell: false, stdio: ["ignore", "ignore", "inherit"] })) === 0;

/** Claude Code's user settings file (CLAUDE_CONFIG_DIR, as Claude Code reads it). */
const claudeSettingsFile = () => join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json");

/** Claude Code's plugin list, or null when it cannot be read. */
function claudePlugins() {
  const r = capture("claude", ["plugin", "list", "--json"]);
  try {
    return r.ok ? JSON.parse(r.stdout) : null;
  } catch {
    return null;
  }
}

/** The chat server's token pair, and the document reader's two when it is used. */
const READER_TOKENS = new Set(["READER_TOKEN", "DOCUMENT_STORE_TOKEN"]);
const tokenPairs = (profile) => TOKEN_PAIRS.filter(([server]) => !READER_TOKENS.has(server) || profile.documents);

const ok = (detail = "") => ({ ok: true, detail });
const missing = (detail = "") => ({ ok: false, detail });
const posixPath = (p) => p.replace(/\\/g, "/");

function nodeVersionOk(version = process.versions.node) {
  const [major, minor] = version.split(".").map(Number);
  return major > NODE_MIN[0] || (major === NODE_MIN[0] && minor >= NODE_MIN[1]);
}

/** Asks before an installer that may need admin rights; in --yes mode the answer is yes. */
async function allowed(ctx, question) {
  if (ctx.yes) return true;
  const yes = ctx.interactive && (await confirm(question));
  // A "no" is not a dropped connection: the step is not tried again (installWithRetries). Steps that
  // cannot install at all on this computer set giveUp too.
  if (!yes) ctx.giveUp = true;
  return yes;
}

/** The environment for an `ollama` command: OLLAMA_HOST is where it serves or finds Ollama (ethps.toml ports.ollama). */
async function ollamaEnv(model = localModelName()) {
  // A model only Ollama's Linux service has is used from its folder, not downloaded again (#464).
  return { ...process.env, ...serveEnvFor(model), OLLAMA_HOST: `127.0.0.1:${await projectPort("ollama")}` };
}

async function ollamaRunning() {
  try {
    const r = await fetch(`http://${(await ollamaEnv()).OLLAMA_HOST}/api/tags`, { signal: AbortSignal.timeout(2000) });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

const localModelName = () => readChoice("localModel") || DEFAULT_LOCAL_MODEL;
/** The local model this setup is for: the one chosen on the setup page, else the saved one, else the default. */
const chosenLocalModel = (ctx) => ctx?.profile?.localModel || localModelName();

/**
 * True when Ollama has the model on disk. Read from its manifest files, so it works while Ollama is
 * stopped (after switching to a hosted model, nothing runs it). Exported for tests.
 */
export function localModelOnDisk(name = localModelName(), dir = undefined) {
  return modelDirOf(name, dir ? [dir] : ollamaModelDirs()) !== null;
}

/** Deletes the local model (`ollama rm`), starting Ollama for it when it is not running. Resolves to true when gone. */
export async function removeLocalModel(name = localModelName()) {
  if (!versionOf("ollama")) return false;
  const env = await ollamaEnv(name);
  let server = null;
  if (!(await ollamaRunning())) {
    server = spawn("ollama", ["serve"], { stdio: "ignore", shell: IS_WINDOWS, env });
    for (let i = 0; i < 30 && !(await ollamaRunning()); i++) await new Promise((r) => setTimeout(r, 500));
  }
  const code = await run("ollama", ["rm", name], { env });
  server?.kill();
  return code === 0 && !localModelOnDisk(name);
}

/**
 * The `node` that MCP clients should start: plain `node` when the user's own PATH finds this Node (it then
 * survives a Homebrew upgrade), else its full path. The launcher adds Node's folder to PATH before running
 * setup and keeps the user's PATH in ETHPS_USER_PATH: with PATH itself, the Node that ETHPS downloaded was
 * always found, and Claude Code, started without ~/.local/bin on its PATH, could not start the server.
 * Exported for tests.
 */
export function nodeCommand(userPath = process.env.ETHPS_USER_PATH ?? process.env.PATH, execPath = process.execPath) {
  const onPath = which("node", userPath);
  return onPath && capture(onPath, ["-p", "process.execPath"]).stdout === execPath ? "node" : posixPath(execPath);
}

/** The Codex config text with `tool_timeout_sec = 120` inside [mcp_servers.ethps], if that table has none. */
export function withCodexTimeout(text) {
  const lines = text.split(/\r?\n/);
  const header = lines.findIndex((l) => l.trim() === "[mcp_servers.ethps]");
  if (header < 0) return text;
  for (let i = header + 1; i < lines.length && !/^\s*\[/.test(lines[i]); i++) {
    if (/^\s*tool_timeout_sec\s*=/.test(lines[i])) return text;
  }
  lines.splice(header + 1, 0, "tool_timeout_sec = 120");
  return lines.join("\n");
}

/** networks.json's light-client nodes for a network, or null. */
function lightClientNodes(network) {
  try {
    const all = JSON.parse(readFileSync(join(ROOT, "packages", "contracts", "networks", "networks.json"), "utf8")).networks;
    const nodes = all[network]?.lightClient;
    return nodes?.consensusRpc && nodes?.executionRpc ? nodes : null;
  } catch {
    return null;
  }
}

/** True when `url` answers with a 2xx within 8 seconds. */
async function reachable(url, init = {}) {
  try {
    return (await fetch(url, { ...init, signal: AbortSignal.timeout(8000) })).ok;
  } catch {
    return false;
  }
}

/** "1.10.1" from a tool's version line ("anvil Version: 1.10.1-stable", "uv 0.13.7 (…)"), or "". */
const versionNumber = (line) => /(\d+)\.(\d+)\.(\d+)/.exec(line ?? "")?.[0] ?? "";
const atLeast = (have, min) => {
  const a = have.split(".").map(Number);
  const b = min.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
};

/**
 * A found tool is used when it is at least the version ETHPS pins. An older one (a stale uv may not read
 * the lockfile, an old Ollama may not run the model) is replaced, for ETHPS only, by its own pinned copy
 * in the tools folder, which comes first on PATH (system.mjs ownBinDirs). Like Node's version check.
 */
function toolCheck(cmd, min) {
  const line = versionOf(cmd);
  if (!line) return missing();
  const have = versionNumber(line);
  if (have && !atLeast(have, min)) return missing(`${have} is older than ${min}; ETHPS installs its own ${min} for itself`);
  return ok(line);
}

/**
 * Runs `attempt(env)` (resolves to an exit code); after a failure, once more trusting this computer's certificates,
 * unless `stop()` says the failure was not about the connection.
 */
async function withSystemCaRetry(attempt, env = process.env, stop = () => false) {
  if ((await attempt(env)) === 0) return true;
  if (stop()) return false;
  console.log("  Trying again with this computer's own certificates (for networks that inspect HTTPS)…");
  return (await attempt(systemCaEnv(env))) === 0;
}

/**
 * pnpm asks before it deletes and rebuilds node_modules (after a pnpm update, or a folder made with other
 * settings). Without a terminal (the setup page, the installers) it cannot ask and stops (#525). Setup has
 * already decided to install, so pnpm rebuilds without asking.
 */
const NO_PURGE_PROMPT = "--config.confirm-modules-purge=false";

/** Words in a pnpm error code that a connection problem can cause: fetches, certificates, proxies, the registry. */
const PNPM_NETWORK_CODE = /FETCH|TARBALL|NETWORK|SOCKET|TIME_?OUT|ECONN|ENOTFOUND|EAI_AGAIN|CERT|SSL|TLS|PROXY|REGISTRY|HTTP/;

/** The pnpm error code (ERR_PNPM_…) in a line of its output when no connection problem causes it, else "". */
export function pnpmLocalError(line) {
  const code = /\bERR_PNPM_[A-Z0-9_]+/.exec(line)?.[0];
  return code && !PNPM_NETWORK_CODE.test(code) ? code : "";
}

/**
 * `pnpm install <args>` in `cwd`, once more trusting this computer's certificates. A pnpm error that the
 * connection does not cause ends it there: no more tries, and the fix text does not blame the internet
 * (ctx.giveUp), because pnpm's own message above says what to fix (#525).
 */
export async function pnpmInstall(args, cwd, ctx) {
  const [cmd, ...pre] = pnpmCommand();
  let local = "";
  const onLine = (line) => (local ||= pnpmLocalError(line));
  const install = (env) => run(cmd, [...pre, "install", ...args, NO_PURGE_PROMPT], { cwd, env: { ...COREPACK_ENV, ...env }, onLine });
  if (await withSystemCaRetry(install, process.env, () => Boolean(local))) return true;
  if (local) ctx.giveUp = true;
  return false;
}

/** Free space in MB where ETHPS, its tools and models go (the home folder), or null when it can't be read. */
function freeMb(path = homedir()) {
  try {
    const s = statfsSync(path);
    return Math.floor((s.bavail * s.bsize) / 1e6);
  } catch {
    return null;
  }
}

/** The setup step that puts a hosted model's API key in .env (API_KEY_ENV names the variable). */
function apiKeyStep(model, { name, label = name, link = "", from = "" }) {
  const envName = API_KEY_ENV[model];
  return {
    label: `${label} API key (.env)`,
    check: () => (readEnv()[envName] ? ok("set") : missing()),
    install: async (ctx) => {
      const key = process.env[envName] || (ctx.interactive ? await askSecret(`Paste your ${name} API key${from} (it is not shown): `) : "");
      if (!key) return false;
      writeEnv({ [envName]: key });
      return true;
    },
    manual: `Add your ${name} key${link ? ` (${link})` : ""} to .env as ${envName}=..., or run ./ethps setup in a terminal to paste it. Prompts then leave this computer, so use test data only.`,
    pageManual: `Paste your ${name} API key in the key field, then click Install again.`,
  };
}

export const COMPONENTS = {
  "os-version": {
    label: "System version",
    check: () => {
      const v = macosVersion();
      if (v === null) return ok(IS_MAC ? "macOS version not read" : "not needed on this system");
      return v[0] >= MACOS_MIN ? ok(`macOS ${v.join(".")}`) : missing(`macOS ${v.join(".")}`);
    },
    // Nothing to install: macOS is updated by the user.
    install: async (ctx) => !(ctx.giveUp = true),
    manual: `The chat page needs macOS ${MACOS_MIN} (Sonoma) or later: its Python packages and Ollama have no build for older versions. Update macOS in System Settings > General > Software Update, then run setup again. Without updating, choose Claude Code, Codex or Claude Desktop on Anvil, which do not need it.`,
  },

  "disk-space": {
    label: "Free disk space",
    // Only a warning: what is already installed needs no new space, and the estimate can't know that.
    optional: true,
    check: (ctx) => {
      const free = freeMb();
      if (free === null) return ok("not checked");
      // Downloads are unpacked (about twice their size), plus room to run.
      const ids = componentsFor(ctx.profile, { download: isDownload(ROOT) });
      const need = 2 * ids.reduce((sum, id) => sum + (COMPONENTS[id]?.downloadMb ?? 0), 0) + 500;
      const gb = (mb) => `${(mb / 1000).toFixed(1)} GB`;
      return free >= need ? ok(`${gb(free)} free`) : missing(`${gb(free)} free; setup may need up to ${gb(need)}`);
    },
    install: async () => false,
    manual: "Free some disk space in your home folder (or choose a hosted model instead of a local one), then click Try again. Setup can go on, but a full disk makes a later step fail.",
  },

  git: {
    label: "Git",
    check: () => (versionOf("git") ? ok(versionOf("git")) : missing()),
    install: async () => false,
    manual: "Install Git from https://git-scm.com/downloads, then run ./ethps setup again.",
  },

  node: {
    label: `Node.js ${NODE_MIN.join(".")} or newer`,
    check: () => (nodeVersionOk() ? ok(`v${process.versions.node}`) : missing(`v${process.versions.node} is too old`)),
    install: async () => false,
    manual: "Install Node.js 22 (LTS) from https://nodejs.org, open a new terminal, then run ./ethps setup again.",
  },

  pnpm: {
    label: "pnpm (through Corepack, which comes with Node)",
    downloadMb: 10,
    network: true,
    check: () => {
      const [cmd, ...pre] = pnpmCommand();
      const r = capture(cmd, [...pre, "--version"], { cwd: ROOT, env: COREPACK_ENV });
      return r.ok ? ok(`pnpm ${r.stdout}`) : missing();
    },
    // Repairs a Corepack that cannot run pnpm (old signing keys, or none in this Node) by installing its own.
    install: ensureCorepack,
    manual: "pnpm could not be set up, even with ETHPS's own Corepack. Check your internet connection, then run ./ethps setup again.",
  },

  "js-deps": {
    label: "JavaScript packages (pnpm install, about 300 MB)",
    downloadMb: 300,
    network: true,
    check: () => {
      const marker = join(ROOT, "node_modules", ".modules.yaml");
      if (!existsSync(marker) || !existsSync(join(ROOT, "node_modules", "@modelcontextprotocol", "sdk"))) return missing();
      return statSync(marker).mtimeMs >= statSync(join(ROOT, "pnpm-lock.yaml")).mtimeMs ? ok("installed") : missing("out of date");
    },
    install: async (ctx) => pnpmInstall(["--frozen-lockfile"], ROOT, ctx),
    manual: "pnpm install failed. Read its message above, fix the problem, then run ./ethps setup again.",
  },

  foundry: {
    label: "Foundry (the local Anvil chain)",
    downloadMb: 140,
    network: true,
    check: () => toolCheck("anvil", FOUNDRY_VERSION),
    // From Foundry's GitHub release, checked and unpacked for this user only: no bash, no admin rights (#325).
    install: async (ctx) => {
      if (!canInstallFoundry()) return !(ctx.giveUp = true);
      if (!(await allowed(ctx, `Download Foundry ${FOUNDRY_VERSION} from its GitHub release into your home folder?`))) return false;
      return installFoundry();
    },
    manual: "Install Foundry from https://getfoundry.sh, open a new terminal, then run ./ethps setup again. Or choose Sepolia instead of Anvil.",
    pageManual: canInstallFoundry()
      ? "Foundry could not be downloaded. Click Try again, or choose Sepolia instead of Anvil."
      : "Foundry has no download for this computer. Choose Sepolia instead of Anvil.",
  },

  uv: {
    label: "uv (installs Python and its packages)",
    downloadMb: 20,
    network: true,
    check: () => toolCheck("uv", UV_VERSION),
    install: async (ctx) => {
      if (!(await allowed(ctx, `Download uv ${UV_VERSION} from its GitHub release into your home folder?`))) return false;
      // From the release archive, checked against its published SHA-256 (tools.mjs), not uv's install script,
      // which skips its checksum on every Mac. Into ETHPS's tools folder, first on its PATH, so it is used
      // even when an older uv is installed; the user's own PATH and shell files stay unchanged.
      return (await installUv()) && Boolean(versionOf("uv"));
    },
    manual: "Install uv from https://docs.astral.sh/uv/getting-started/installation/, open a new terminal, then run ./ethps setup again.",
    pageManual: canInstallUv()
      ? "uv could not be downloaded. Click Try again."
      : "uv has no download for this computer, so the chat page can't be set up on it. Choose Claude Code, Codex or Claude Desktop instead.",
  },

  "python-deps": {
    label: "Python and the chat server's packages (uv sync)",
    downloadMb: 250,
    network: true,
    check: () => (pythonSynced(AGENT_DIR) ? ok("installed") : missing(existsSync(join(AGENT_DIR, ".venv")) ? "not complete or out of date" : "")),
    install: async () => withSystemCaRetry((env) => run("uv", UV_SYNC, { cwd: AGENT_DIR, shell: false, env })),
    manual: "uv sync failed in packages/agent. Read its message above, fix the problem, then run ./ethps setup again.",
  },

  "chat-tokens": {
    label: "Access tokens for the local servers (.env)",
    check: (ctx) => {
      const env = readEnv();
      const good = tokenPairs(ctx.profile).every(([s, p]) => (env[s] ?? "").length >= 16 && env[s] === env[p]);
      return good ? ok("set") : missing();
    },
    install: async (ctx) => {
      const values = tokenValues(readEnv(), tokenPairs(ctx.profile));
      if (Object.keys(values).length) writeEnv(values);
      return true;
    },
    manual: "Could not write .env. Check that the repository folder is writable, then run ./ethps setup again.",
  },

  "chat-models": {
    label: "The chat page's models (scope guard and span reader, about 50 MB, with gh)",
    downloadMb: 50,
    network: true,
    check: () => {
      const models = externalModels(ROOT);
      if (!models) return ok("in this folder");
      const problems = modelProblems(models, modelsDir(readMarker(ROOT).version));
      return problems.length ? missing(problems.every((p) => p.problem === "missing") ? "not downloaded yet" : "changed") : ok("downloaded");
    },
    install: async () => {
      const result = await downloadModels(ROOT);
      console.log(`  ${result.text}`);
      return result.ok;
    },
    manual: "Install gh from https://cli.github.com, run gh auth login, then run setup again. Or install from the ETHPS zip, which includes the models.",
  },

  ollama: {
    label: "Ollama (runs the model on this computer)",
    downloadMb: IS_MAC ? 190 : 1700,
    network: true,
    check: () => toolCheck("ollama", OLLAMA_VERSION),
    // From Ollama's GitHub release, checked and unpacked for this user only: no sudo, Homebrew or winget (#325).
    // `ethps start` runs `ollama serve` itself, so the app and its background service are not needed.
    install: async (ctx) => {
      if (!canInstallOllama()) return !(ctx.giveUp = true);
      if (!(await allowed(ctx, `Download Ollama ${OLLAMA_VERSION} from its GitHub release into your home folder (up to 1.7 GB)?`))) return false;
      return installOllama();
    },
    manual: "Install Ollama from https://ollama.com/download, then run ./ethps setup again. Or choose a hosted model instead.",
    pageManual: canInstallOllama()
      ? "Ollama could not be downloaded. Click Try again, or go back and choose a hosted model."
      : "Ollama has no download for this computer. Install it from https://ollama.com/download and click Try again, or choose a hosted model.",
  },

  "ollama-model": {
    label: `The local model (${DEFAULT_LOCAL_MODEL} unless you chose another, about 5 GB)`,
    downloadMb: 5200,
    network: true,
    // Read from Ollama's files first, so a model already on this computer is never downloaded again, even while
    // Ollama is stopped or when only its Linux service has it (#464). The setup page's choice comes before the
    // saved one: the settings step that saves it runs after this one.
    check: async (ctx) => {
      const name = chosenLocalModel(ctx);
      if (localModelOnDisk(name)) return ok(`${name}, already on this computer`);
      const tags = await ollamaRunning();
      if (!tags) return missing(`${name} not downloaded`);
      const have = (tags.models ?? []).some((m) => m.name === name || m.name === `${name}:latest`);
      return have ? ok(name) : missing(`${name} not downloaded`);
    },
    install: async (ctx) => {
      const name = chosenLocalModel(ctx);
      if (!(await allowed(ctx, `Download the model ${name} with Ollama (several GB)?`))) return false;
      const env = await ollamaEnv(name);
      let server = null;
      if (!(await ollamaRunning())) {
        server = spawn("ollama", ["serve"], { stdio: "ignore", shell: IS_WINDOWS, env });
        for (let i = 0; i < 30 && !(await ollamaRunning()); i++) await new Promise((r) => setTimeout(r, 500));
      }
      const code = await run("ollama", ["pull", name], { env, idleMs: PULL_IDLE_MS });
      server?.kill();
      return code === 0;
    },
    manual: "Start Ollama, then run: ollama pull qwen3:8b (or the model you set). Then run ./ethps setup again.",
  },

  "api-key-openrouter": apiKeyStep("openrouter", { name: "OpenRouter" }),
  "api-key-anthropic": apiKeyStep("anthropic", { name: "Anthropic" }),
  "api-key-openai": apiKeyStep("openai", { name: "OpenAI", link: "https://platform.openai.com/api-keys" }),
  "api-key-gemini": apiKeyStep("gemini", {
    name: "Gemini",
    label: "Google Gemini",
    link: "https://aistudio.google.com/apikey",
    from: " from Google AI Studio",
  }),

  "light-client-nodes": {
    label: "The nodes that double-check payments (Helios light client)",
    optional: true,
    // Helios (the page's light client) checks payment reads against these two public nodes (networks.json).
    // Without them payments still work, checked by one node only: so this only warns.
    check: async (ctx) => {
      const nodes = lightClientNodes(ctx.profile.network);
      if (!nodes) return ok("not used on this network");
      const [consensus, execution] = await Promise.all([
        reachable(`${nodes.consensusRpc.replace(/\/+$/, "")}/eth/v1/beacon/light_client/finality_update`),
        reachable(nodes.executionRpc, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) }),
      ]);
      return consensus && execution ? ok("reachable") : missing(`${consensus ? "" : new URL(nodes.consensusRpc).host + " "}${execution ? "" : new URL(nodes.executionRpc).host}`.trim() + " not reachable");
    },
    install: async () => false,
    manual:
      "The light client's public nodes could not be reached from this computer (a firewall or a network that blocks them). Payments still work, but are checked by one node instead of two. Try again on another network if you want both.",
  },

  "zkapi-client": {
    label: "zkAPI client for Sepolia (pays the model from a private deposit, about 46 MB, with gh)",
    downloadMb: 25,
    network: true,
    optional: true,
    // Where zkapi-bundle.json has a build (Linux x86-64, macOS), ETHPS installs the client and `ethps start` runs it (zkapi-client.mjs): installed, with the
    // Sepolia access password saved. Elsewhere there is no build yet, so a client the user runs must answer at
    // [model.zkapi] base_url (with Tor, routing and the intent judge may have their own, #298).
    check: async () => {
      if (zkapiClientSupported()) {
        if (!zkapiBundleInstalled()) return missing("not installed");
        return zkapiPasswordSaved() ? ok(`installed in ${zkapiBundleDir()}`) : missing("the Sepolia access password is not saved");
      }
      // One on another machine is not asked from here while LLM_PROXY_URL is set: that would show it this computer's address.
      // The settings loader needs the JavaScript packages, which a fresh download gets only at a later step: until then
      // there is nothing to ask, and the plan must still show (the setup page's "See what will be installed").
      const settings = await projectSettings().catch(() => null);
      if (!settings) return missing(ZKAPI_UNSUPPORTED);
      const clients = await checkZkapiClients(settings);
      const failing = clients.find((c) => c.problem);
      if (failing) return missing(failing.lane === "chat" ? failing.problem : `${failing.name} (${failing.setting}): ${failing.problem}`);
      const asked = clients.filter((c) => c.asked).map((c) => c.url);
      const notAsked = clients.filter((c) => !c.asked).map((c) => c.url);
      return ok([asked.length ? `answering at ${asked.join(", ")}` : "", notAsked.length ? `not asked from here (through your private connection): ${notAsked.join(", ")}` : ""].filter(Boolean).join("; "));
    },
    install: async (ctx) => {
      if (!zkapiClientSupported()) return !(ctx.giveUp = true);
      const installed = await installZkapiBundle();
      console.log(`  ${installed.text}`);
      if (!installed.ok) return false;
      if (zkapiPasswordSaved() && !ctx.zkapiPassword) return true;
      // The setup page sends it with its answers; in a terminal it is asked for here. Never on a command line.
      const password = ctx.zkapiPassword || (ctx.interactive ? await askSecret("Paste the zkAPI Sepolia access password (it is not shown): ") : "");
      if (!password) {
        // Installed: the password can come later, from Settings > zkAPI. Not a failure to retry.
        ctx.note = "Installed. Enter zkAPI's Sepolia access password in Settings > zkAPI once ETHPS runs (or run ./ethps setup in a terminal).";
        console.log(`  ${ctx.note}`);
        return true;
      }
      const problem = zkapiPasswordProblem(password);
      if (problem) {
        console.log(`  ${problem}`);
        return false;
      }
      saveZkapiPassword(password);
      return true;
    },
    manual: zkapiClientSupported()
      ? "If only the password is missing, enter it in Settings > zkAPI once ETHPS runs. Otherwise install gh from https://cli.github.com and run gh auth login (the client comes from the repository's release), then run ./ethps setup again. Until both are there, the chat shows an error."
      : `${ZKAPI_UNSUPPORTED} For a local test client (Linux with Docker): ./ethps zkapi setup, then ./ethps zkapi up; scripts/zkapi-local/README.md says more.`,
    pageManual: zkapiClientSupported()
      ? "The zkAPI client could not be installed: gh (GitHub's command-line tool) must be installed and logged in, since it comes from the repository's release. If only the password is missing, enter it in Settings > zkAPI once ETHPS runs."
      : ZKAPI_UNSUPPORTED,
  },

  "document-reader": {
    label: "Document reader (checks links and PDFs you share)",
    downloadMb: 150,
    network: true,
    check: () => {
      if (!pythonSynced(READER_DIR)) return missing(existsSync(join(READER_DIR, ".venv")) ? "not complete or out of date" : "");
      return wasmRuntimeInstalled(READER_DIR) ? ok("installed") : missing("installed, but not the sandbox that checks links or the data for reading pictures");
    },
    install: async (ctx) => {
      const code = await run("uv", UV_SYNC, { cwd: READER_DIR, shell: false });
      if (code !== 0) return false;
      if (!(await installWasmRuntime(READER_DIR))) return false;
      if (!IS_WINDOWS && !IS_MAC && !which("bwrap") && !which("docker") && !which("podman")) {
        // Shown on the page too (ctx.note): without a sandbox, PDFs open in a plain subprocess, which is less safe.
        ctx.note = "Works, but PDFs are opened with less protection. For the full sandbox, install bubblewrap (on Ubuntu or Debian: sudo apt install bubblewrap).";
        console.log(`Note: ${ctx.note}`);
      }
      return true;
    },
    manual:
      "Setting up packages/security/document_reader failed (uv sync, or downloading the WebAssembly sandbox that checks links or the data for reading pictures). Read the message above, fix the problem, then run ./ethps setup again.",
  },

  settings: {
    label: "Your choices (network, model)",
    check: (ctx) => {
      const network = readChoice("network") || "sepolia";
      if (network !== ctx.profile.network) return missing(`network is ${network}`);
      if (ctx.profile.uses.includes("chat") && (readChoice("provider") || "ollama") !== ctx.profile.model) return missing("model not set");
      if (ctx.profile.model === "ollama" && ctx.profile.localModel && localModelName() !== ctx.profile.localModel) return missing("local model not set");
      return ok(ctx.profile.network);
    },
    install: async (ctx) => {
      const choices = { network: ctx.profile.network };
      if (ctx.profile.uses.includes("chat")) {
        choices.provider = ctx.profile.model;
        if (ctx.profile.model === "ollama" && ctx.profile.localModel) choices.localModel = ctx.profile.localModel;
        if (ctx.profile.model === "openrouter" && !readChoice("model")) choices.model = DEFAULT_OPENROUTER_MODEL;
        if (ctx.profile.model === "zkapi" && !(readChoice("model") ?? "").includes("/")) choices.model = DEFAULT_OPENROUTER_MODEL;
        if (ctx.profile.model === "anthropic" && (readChoice("model") ?? "").includes("/")) choices.model = "";
        if (ctx.profile.model === "gemini" && !(readChoice("model") ?? "").startsWith("gemini")) choices.model = "";
        if (ctx.profile.model === "openai" && !isOpenAiModel(readChoice("model") ?? "")) choices.model = "";
      }
      writeChoices(choices);
      return true;
    },
    manual: "Could not save your choices. Check that the repository folder is writable, then run ./ethps setup again.",
  },

  "installed-copy": {
    label: "The installed copy that Claude Code, Codex and Claude Desktop run (read-only, outside this folder)",
    network: true,
    // Its packages (a download installs them only here, #330); pnpm's store makes a second install cheap.
    downloadMb: 300,
    check: (ctx) => {
      if (isInstalledCopy(ROOT)) return checkInstall(ROOT).problems.length ? missing("its files were changed") : ok("this is the installed copy");
      if (isDownload(ROOT) && checkInstall(ROOT).problems.length) return missing("this download's files do not match its manifest");
      const current = currentInstall(HOME);
      if (!current) return missing("not installed yet");
      const files = sourceFiles(ROOT);
      if (!files || current.id !== installId(packageVersion(), fileHashes(ROOT, files))) return missing("older than this folder");
      if (checkInstall(current.path).problems.length) return missing("its files were changed");
      return copyHasDeps(current.path, ctx?.profile) ? ok(current.path) : missing("without the chat server's Python packages");
    },
    install: async (ctx) => {
      const commit = capture("git", ["rev-parse", "HEAD"], { cwd: ROOT }).stdout || (readMarker(ROOT)?.commit ?? "");
      const result = await installCopy({ from: ROOT, home: HOME, data: DATA_DIR, version: packageVersion(), commit, deps: (path) => installCopyDeps(path, ctx), ready: (path) => copyHasDeps(path, ctx.profile) });
      if (!result.ok) {
        console.log(`  ${result.message}`);
        return false;
      }
      console.log(`  ${result.reused ? "Already installed" : "Installed"} in ${result.path}; your settings stay in ${DATA_DIR}.`);
      return true;
    },
    manual: "Could not install the copy. Check that your home folder has space and can be written to, then run ./ethps install again.",
  },

  "claude-deny": {
    label: "Stop Claude Code's file tools from editing the installed copy",
    check: () => {
      try {
        const deny = JSON.parse(readFileSync(claudeSettingsFile(), "utf8")).permissions?.deny ?? [];
        return denyRules(HOME).every((rule) => deny.includes(rule)) ? ok("set") : missing();
      } catch {
        return missing();
      }
    },
    install: async () => {
      const file = claudeSettingsFile();
      let settings = {};
      if (existsSync(file)) {
        try {
          settings = JSON.parse(readFileSync(file, "utf8"));
        } catch {
          return false;
        }
        copyFileSync(file, `${file}.bak`);
      }
      try {
        const updated = withDenyRules(settings, denyRules(HOME));
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, `${JSON.stringify(updated, null, 2)}\n`);
        return true;
      } catch {
        return false;
      }
    },
    get manual() {
      return `Could not change ${claudeSettingsFile()} (it is not valid JSON, or cannot be written). Add these to "permissions": { "deny": [...] } there yourself: ${denyRules(HOME).join(", ")}.`;
    },
  },

  "mcp-claude": {
    label: "Register with Claude Code (as a plugin)",
    check: () => {
      if (!which("claude")) return missing("Claude Code not found");
      const plugin = (claudePlugins() ?? []).find((p) => p.id === PLUGIN_ID);
      if (!plugin) return missing();
      return plugin.mcpServers?.ethps?.args?.includes(installedServer()) ? ok("installed") : missing("runs another copy");
    },
    install: async (ctx) => {
      const root = installedRoot();
      if (!which("claude") || !root) return false;
      const old = capture("claude", ["mcp", "get", "ethps"]);
      if (old.ok) {
        console.log("An older manual setup (claude mcp add ethps) would fight the plugin over the wallet page's port.");
        if (await allowed(ctx, "Remove the old setup?")) await run("claude", ["mcp", "remove", "ethps"]);
      }
      const repoPlugin = JSON.parse(readFileSync(join(root, ".claude-plugin", "plugin.json"), "utf8"));
      writePlugin(HOME, pluginFiles(repoPlugin, root, nodeCommand(), readMarker(root)?.id ?? "0.0.0"));
      // Adding it again points an existing "helloworld" marketplace (an older setup's clone) here.
      // quoted: a user name with a space reached Claude Code cut short ("Path does not exist: C:\Users\First", #342).
      if ((await run("claude", ["plugin", "marketplace", "add", quoted(pluginDir(HOME))])) !== 0) return false;
      const installed = (claudePlugins() ?? []).some((p) => p.id === PLUGIN_ID);
      return (await run("claude", ["plugin", installed ? "update" : "install", PLUGIN_ID])) === 0;
    },
    // Taking Claude Code out of the ways ETHPS is used (#327): the plugin goes, the deny rules stay (harmless).
    unregister: async () => {
      if (!which("claude")) return true;
      if (!(claudePlugins() ?? []).some((p) => p.id === PLUGIN_ID)) return true;
      return (await run("claude", ["plugin", "uninstall", PLUGIN_ID])) === 0;
    },
    manual: "Install Claude Code (https://claude.com/claude-code), then run ./ethps setup again. Or leave out --use claude.",
    after: "In Claude Code, type /reload-plugins (or start a new conversation), then ask about your wallet.",
  },

  "mcp-codex": {
    label: "Register with Codex",
    check: () => {
      if (!which("codex")) return missing("Codex not found");
      const r = capture("codex", ["mcp", "get", "ethps"]);
      const server = installedServer();
      return server && r.ok && r.stdout.includes(server) ? ok("registered") : missing();
    },
    install: async () => {
      const server = installedServer();
      if (!which("codex") || !server) return false;
      if (capture("codex", ["mcp", "get", "ethps"]).ok) await run("codex", ["mcp", "remove", "ethps"]);
      if ((await run("codex", ["mcp", "add", "ethps", "--", quoted(nodeCommand()), "--experimental-strip-types", quoted(server)])) !== 0) return false;
      // A payment call waits up to about 90 seconds for the user's approval.
      const config = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "config.toml");
      if (existsSync(config)) writeFileSync(config, withCodexTimeout(readFileSync(config, "utf8")));
      return true;
    },
    unregister: async () => {
      if (!which("codex") || !capture("codex", ["mcp", "get", "ethps"]).ok) return true;
      return (await run("codex", ["mcp", "remove", "ethps"])) === 0;
    },
    manual: "Install Codex (https://developers.openai.com/codex/cli), then run ./ethps setup again. Or leave out --use codex.",
    after: "Start a new Codex session, then ask about your wallet.",
  },

  "mcp-desktop": {
    label: "Register with Claude Desktop",
    check: () => {
      try {
        const entry = JSON.parse(readFileSync(claudeDesktopConfig(), "utf8")).mcpServers?.ethps;
        if (!entry) return missing();
        if (!entry.args?.includes(installedServer())) return missing("runs another copy");
        // A Node that is gone (an upgrade removed its folder): Claude Desktop cannot start the server.
        return typeof entry.command === "string" && existsSync(entry.command) ? ok("registered") : missing("its Node is gone");
      } catch {
        return missing();
      }
    },
    // The installed copy's own script registers that copy.
    install: async () => {
      const root = installedRoot();
      if (!root) return false;
      return (await run(process.execPath, ["--experimental-strip-types", join(root, "scripts", "ethps", "install-desktop-mcp.ts")], { cwd: root, shell: false })) === 0;
    },
    unregister: async () => {
      const file = claudeDesktopConfig();
      if (!file || !existsSync(file)) return true;
      try {
        const config = JSON.parse(readFileSync(file, "utf8"));
        if (!config.mcpServers?.ethps) return true;
        delete config.mcpServers.ethps;
        copyFileSync(file, `${file}.bak`);
        writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
        return true;
      } catch {
        return !existsSync(file);
      }
    },
    manual: "Install Claude Desktop (https://claude.ai/download), open it once, then run ./ethps setup again. Or leave out --use desktop.",
    after: "Quit Claude Desktop completely (tray or menu bar icon, Quit) and open it again.",
  },

  shortcuts: {
    label: "The ETHPS icon (desktop and app menu): starts ETHPS and opens the app",
    optional: true,
    check: async () => {
      const { launchTarget, shortcutsCurrent } = await import("./shortcuts.mjs");
      return shortcutsCurrent(launchTarget()) ? ok("ready") : missing();
    },
    install: async () => {
      const { writeShortcuts } = await import("./shortcuts.mjs");
      const result = await writeShortcuts();
      if (!result.ok) console.log(`  ${result.message}`);
      return result.ok;
    },
    manual: "Without the icon, start ETHPS with ./ethps start (or ./ethps start --background). ./ethps shortcuts makes the icon later.",
    after: "Click the ETHPS icon on your desktop or in the app menu to start ETHPS and open the app.",
  },

  metamask: {
    label: "MetaMask in your browser",
    optional: true,
    check: () => {
      const found = findMetaMask();
      return found.length ? ok(`found in ${found.join(", ")}`) : missing("not found (it may be in a browser ETHPS doesn't check)");
    },
    install: async (ctx) => {
      // The setup page links it on its last screen instead (#329): a tab opening halfway through setup is lost.
      if (ctx.page) {
        ctx.note = "Not found in your browsers. The last screen of setup links to MetaMask's download.";
        return true;
      }
      const opened = openUrl(DOWNLOAD_URL);
      console.log(
        opened
          ? `Opened ${DOWNLOAD_URL} in your browser. Add MetaMask there; browsers do not let programs add extensions for you.`
          : `Open ${DOWNLOAD_URL} in your browser and add MetaMask; browsers do not let programs add extensions for you.`,
      );
      return true;
    },
    manual: `Add MetaMask to your browser from ${DOWNLOAD_URL}.`,
  },
};

/**
 * What the setup page says instead of `manual` (#325): its users have no terminal, so no commands, no
 * file edits and no "run ./ethps setup again", only things to do on the computer, then Try again.
 * A component's own `pageManual` (Foundry, uv, Ollama) wins over these.
 */
const PAGE_MANUALS = {
  git: "Install Git from https://git-scm.com/downloads, then click Try again.",
  node: "Node.js could not be found. Close this page and its window, then double-click Install ETHPS again.",
  pnpm: "pnpm could not be downloaded. Click Try again.",
  "js-deps": "The JavaScript packages could not be installed. The installer's last lines are shown above. Click Try again.",
  "python-deps": "The chat server's Python packages could not be installed. The installer's last lines are shown above. Click Try again.",
  "chat-tokens": "ETHPS could not write to its own folder. Move the unpacked ETHPS folder somewhere you can save files (like your Documents folder), then double-click Install ETHPS there.",
  "ollama-model": "The model could not be downloaded. Click Try again: the download continues where it stopped.",
  "zkapi-client":
    "zkAPI needs its client (zkapi-clientd). Where ETHPS has a build of it, setup downloads it (gh must be installed and logged in) and Settings > zkAPI asks for the access password; elsewhere, start your own so it answers at http://127.0.0.1:8787/v1, then click Try again. Or go back and choose another model.",
  "document-reader": "The document reader could not be set up. The installer's last lines are shown above. Click Try again. The chat page needs it: it checks the links and PDFs you share.",
  settings: "ETHPS could not save your choices in its own folder. Move the unpacked ETHPS folder somewhere you can save files (like your Documents folder), then double-click Install ETHPS there.",
  "installed-copy": "ETHPS could not be copied into your home folder. Check that the disk has a few GB free, then click Try again.",
  "claude-deny": "ETHPS could not update Claude Code's settings file (~/.claude/settings.json). Check that it is not open in another program, then click Try again.",
  "mcp-claude": "Claude Code was not found. Install it from https://claude.com/claude-code and click Try again, or go back and untick Claude Code.",
  "mcp-codex": "Codex was not found. Install it from https://developers.openai.com/codex/cli and click Try again, or go back and untick Codex.",
  "mcp-desktop": "Claude Desktop was not found. Install it from https://claude.ai/download, open it once, then click Try again. Or go back and untick Claude Desktop.",
  shortcuts: "The ETHPS icon could not be made. Open ETHPS with the button below instead.",
  metamask: "Add MetaMask to your browser from https://metamask.io/download/ (a tab with it may have opened).",
};
for (const [id, text] of Object.entries(PAGE_MANUALS)) if (COMPONENTS[id] && !COMPONENTS[id].pageManual) COMPONENTS[id].pageManual = text;

/** The fix text for a step: the page's wording when the setup page runs it (ctx.page). */
const manualOf = (c, ctx) => (ctx.page && c.pageManual) || c.manual;

/* ------------------------------------------------------------------ checking and installing */

/** Each component with its current status: [{ id, c, status }]. */
export async function evaluate(ids, ctx) {
  const rows = [];
  for (const id of ids) rows.push({ id, c: COMPONENTS[id], status: await COMPONENTS[id].check(ctx) });
  return rows;
}

/**
 * Installs the rows that are not ok, in order, printing each step. Stops at the first required one that
 * fails and returns false; an optional one that can't be installed prints what to do by hand and goes on.
 * `onStep(id, state, text)` hears each step as well: "running", then "done", "manual" (optional, do it by
 * hand: `text` says how) or "failed" (`text` says how to fix it). The setup page (#164) shows them.
 *
 * Once a step has installed something, every later step is checked again before it is skipped: a new
 * installed copy makes the MCP registrations and the ETHPS icon that were fine a moment ago point at the
 * old one.
 */
export async function installMissing(rows, ctx, onStep = ctx.onStep ?? (() => {})) {
  let changed = false;
  for (const row of rows) {
    if (ctx.cancel?.cancelled) {
      onStep(row.id, "cancelled", "");
      return false;
    }
    if (row.status.ok) {
      if (!changed) continue;
      const now = await row.c.check(ctx);
      if (now.ok) continue;
      row.status = now;
    }
    changed = true;
    console.log(`\n→ ${row.c.label}`);
    onStep(row.id, "running", "");
    const { done, after } = await installWithRetries(row, ctx, onStep);
    if (ctx.cancel?.cancelled) {
      console.log("  Cancelled.");
      onStep(row.id, "cancelled", "");
      return false;
    }
    if (done && (after.ok || row.c.optional)) {
      console.log("  ✓ done");
      onStep(row.id, "done", ctx.note ?? "");
      continue;
    }
    if (row.c.optional) {
      console.log(`  ${manualOf(row.c, ctx)}`);
      onStep(row.id, "manual", manualOf(row.c, ctx));
      continue;
    }
    const fix = row.c.network && !ctx.giveUp ? INTERNET + manualOf(row.c, ctx) : manualOf(row.c, ctx);
    console.log(`  ✗ ${fix}`);
    onStep(row.id, "failed", fix);
    return false;
  }
  return true;
}

/**
 * Runs a step's install, and for a downloading step tries again (NETWORK_TRIES in all) while it fails:
 * a dropped connection often comes back. Every step is safe to run again (#324).
 */
async function installWithRetries(row, ctx, onStep) {
  const tries = row.c.network ? NETWORK_TRIES : 1;
  let done = false;
  let after = { ok: false };
  for (let attempt = 1; attempt <= tries && !ctx.cancel?.cancelled; attempt++) {
    if (attempt > 1) {
      const text = `Trying again (${attempt} of ${tries}): the last try did not finish, often because of the internet connection.`;
      console.log(`  ${text}`);
      onStep(row.id, "running", text);
      await new Promise((r) => setTimeout(r, (ctx.retryWaitMs ?? RETRY_WAIT_MS) * (attempt - 1)));
      if (ctx.cancel?.cancelled) break;
    }
    ctx.giveUp = false;
    ctx.note = undefined;
    done = await row.c.install(ctx);
    after = done ? await row.c.check(ctx) : { ok: false };
    if ((done && (after.ok || row.c.optional)) || ctx.giveUp) break;
  }
  return { done, after };
}

/** Stops a running setup (the setup page's Cancel): the step running now is stopped and none after it starts. */
export function cancelInstall(cancel) {
  cancel.cancelled = true;
  stopRunning();
}
