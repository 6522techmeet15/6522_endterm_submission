/* global process, console */
/**
 * The `ethps` command: install, run, update and check ETHPS on this computer.
 *
 *   ./ethps setup     ask how you want to use ETHPS, show what that needs, install only that
 *   ./ethps start     run what your setup needs (the app's own chat); MCP clients start themselves.
 *                     --background: run it detached, open the page and return
 *   ./ethps stop      stop what `ethps start` started (from any terminal)
 *   ./ethps status    is ETHPS running, and is each service answering
 *   ./ethps model     show or change the chat page's model (installs what it needs, restarts ETHPS)
 *   ./ethps network   show or change the network
 *   ./ethps install   copy this version to a read-only folder for Claude Code, Codex and Claude Desktop to run
 *   ./ethps update    get the latest version (git pull) and redo only the setup steps that changed
 *   ./ethps doctor    check that everything your setup needs is there, and say how to fix what is not
 *   ./ethps version   show the version and commit
 *   ./ethps browser   open the app in a separate Chrome or Firefox window whose traffic goes through Tor (--chrome, --firefox)
 *   ./ethps zkapi     set up, start, stop and check the local zkAPI test stack (scripts/zkapi-local)
 *
 * On Windows use `ethps` (ethps.cmd) instead of `./ethps`. Nothing is ever updated automatically.
 * No dependencies: Node 22 or later.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkInstall, ethpsHome, installProblemMessage, readMarker } from "../../packages/shared/config/install.mjs";
import { downloadModels, modelEnv } from "./models.mjs";
import { COMPONENTS, evaluate, installMissing } from "./components.mjs";
import { DEFAULT_LOCAL_MODEL, readChoice, readEnv, readProfile, settingsModule, writeEnv, writeProfile } from "./config.mjs";
import { TOR_PORTS, torPorts, torProxy } from "./tor.mjs";
import { commandTarget, isDownload } from "./install.mjs";
import { checkForUpdate, installUpdate } from "./release.mjs";
import { componentsFor, MCP_USES, MODELS, NETWORKS, normalizeProfile, updateStepsFor, USE_LABELS } from "./plan.mjs";
import { NOT_ON_WINDOWS, onWindows } from "./zkapi-client.mjs";
import { browserChoice, openTorBrowser } from "./browser.mjs";
import { claudeDesktopConfig } from "./desktop-config.mjs";
import { openFromIcon, restartIfRunning, runInstance, start, startBackground, status, stopInstance, zkapiClientProblem } from "./start.mjs";
import { checkZkapiClients } from "./zkapi.mjs";
import { removeShortcuts, writeShortcuts } from "./shortcuts.mjs";
import { applyModel, applyNetwork, currentModel, MODEL_LABELS } from "./switch.mjs";
import { DATA_PARTS, runUninstall, TOOL_LABELS, TOOLS, toolsPresent, zkapiWalletWarning } from "./uninstall.mjs";
import { installedOllamaModels } from "./local-models.mjs";
import { capture, choose, closePrompts, confirm, interactive, ROOT, run, tick, which, widenPath } from "./system.mjs";

const HELP = `ETHPS: the wallet assistant, on your computer.

Usage: ./ethps <command> [options]      (Windows: ethps <command>)

Commands:
  setup     Ask how you want to use ETHPS and install only what that needs.
  setup-page  The same, in your browser (what the Install ETHPS file runs).
  start     Run what your setup needs, then open the app.
            --background: keep it running after this command returns.
  stop      Stop what ./ethps start started, from any terminal.
  uninstall Remove ETHPS from this computer: the installed copy, the icon, its entries in Claude Code,
            Codex and Claude Desktop. Asks what else to remove; nothing else goes unless chosen.
            --remove-data=settings,contacts,chats (--remove-settings: all three), --remove-model (the
            one ETHPS uses) or --remove-models=name,name, --remove-tools (all) or
            --remove-tools=ollama,foundry,uv,node. --yes: no questions.
  uninstall-page  The same, in your browser (what the Uninstall ETHPS file runs).
  status    Show whether ETHPS is running and each service answers.
  open      Open the app, starting ETHPS in the background first if needed (what the ETHPS icon runs).
            With a proxy set up (Tor), it opens the private browser window; if that
            cannot open, it asks before using your normal browser.
  shortcuts Make the ETHPS icon on the desktop and in the app menu (Start Menu, Applications).
            --remove: remove it.
  model     Show the chat page's model, or change it:
              ./ethps model ollama [--name qwen3:8b]
              ./ethps model openrouter [--name openai/gpt-4o-mini]
              ./ethps model anthropic [--name <Anthropic model id>]
              ./ethps model openai [--name <OpenAI model id>]
              ./ethps model gemini [--name <Gemini model id>]
              ./ethps model zkapi [--name <OpenRouter model id>]
            Installs only what the new model needs, then restarts ETHPS if it runs in the background.
  network   Show the network, or change it: ./ethps network sepolia|anvil|…
  install   Copy this version to a read-only folder outside the repository and
            point Claude Code, Codex and Claude Desktop at it, so an assistant
            working here cannot change the code that checks it. Setup does
            this too; run it again after you change the code.
  update    Get the latest version and redo only the setup steps that changed.
            In an installed copy: install the latest release (needs gh logged in;
            --yes installs without asking).
  doctor    Check your setup and say how to fix anything missing.
  version   Show the version and commit.
  browser   Open the app in a separate Chrome or Firefox window whose traffic,
            MetaMask's included, goes through your proxy (BROWSER_PROXY_URL, else
            LLM_PROXY_URL, e.g. Tor). --chrome or --firefox picks the browser
            (default: Chrome, else Firefox). --setup opens the same window once
            for setting MetaMask up: only Google's and Apple's sign-in pages,
            which refuse Tor, are reached directly.
  zkapi     The local zkAPI test stack (local chain, test keys; Linux x86-64 with Docker only, not Windows or macOS):
              ./ethps zkapi setup    once: download the sources at pinned versions, build the image
              ./ethps zkapi up       start it (the client answers at http://127.0.0.1:8797/v1)
              ./ethps zkapi down     stop it
              ./ethps zkapi status   what runs, and whether the client answers like a model server

Options for setup (skip the questions, for scripts and AI assistants):
  --use claude,codex,desktop,chat   Where the assistant runs (one or more).
  --network sepolia|anvil           Public testnet or a local chain.
  --model ${MODELS.join("|")}
                                    For --use chat: local model or a hosted one.
  --local-model <name>              For --model ollama: a model already in Ollama, instead of ${DEFAULT_LOCAL_MODEL}.
  --tor                             For --use chat: hide your internet address through Tor (it must be running).
  --documents                       Kept for older scripts: the document reader is always set up with chat.
  --yes                             Install without asking.
  --plan                            Only show what would be installed.
API keys and the optional settings (Etherscan, Safe Browsing, a proxy, your own RPC) are never options:
setup asks for a key in a terminal, and ./ethps setup-page sets the optional ones (or put them in .env).
`;

export function parseArgs(argv) {
  const first = argv[0] === "--version" || argv[0] === "-v" ? "version" : argv[0];
  const out = { command: first && !first.startsWith("-") ? first : "help", flags: {}, args: [] };
  const rest = out.command === "help" ? argv : argv.slice(1);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith("--")) {
      out.args.push(a);
      continue;
    }
    const [key, inline] = a.slice(2).split("=", 2);
    // --remove-tools alone means all of them; --remove-tools=ollama,node names some (uninstall).
    if (key === "remove-tools" && inline !== undefined && inline !== "true" && inline !== "false") out.flags[key] = inline;
    else if (["yes", "plan", "documents", "tor", "help", "background", "supervisor", "remove", "chrome", "firefox", "setup", "keep-settings", "remove-settings", "remove-model", "remove-tools"].includes(key)) out.flags[key] = inline === undefined ? true : inline !== "false";
    else out.flags[key] = inline ?? rest[++i];
  }
  return out;
}

function version() {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const marker = readMarker(ROOT);
  if (marker) {
    const what = marker.id ? `installed copy ${marker.id}` : "download, not installed yet";
    return { version: marker.version ?? pkg.version, commit: (marker.commit ?? "unknown").slice(0, 12), branch: what };
  }
  const commit = capture("git", ["describe", "--always", "--dirty"], { cwd: ROOT }).stdout || "unknown";
  const branch = capture("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: ROOT }).stdout || "unknown";
  return { version: pkg.version, commit, branch };
}

/* ------------------------------------------------------------------ setup */

function detectedClients() {
  // Claude Desktop has no command: its settings folder exists once it has run here (#466).
  return { claude: Boolean(which("claude")), codex: Boolean(which("codex")), desktop: Boolean(claudeDesktopConfig()) };
}

async function askProfile(saved) {
  const found = detectedClients();
  const hint = (u) => (found[u] ? "  ← found on this computer" : "");
  const uses = [];
  const how = await choose(
    "How do you want to use ETHPS?",
    [
      { value: "claude", label: `With Claude Code: Claude is the assistant, nothing else to install${hint("claude")}` },
      { value: "codex", label: `With Codex${hint("codex")}` },
      { value: "desktop", label: `With the Claude Desktop app${hint("desktop")}` },
      { value: "chat", label: "In the app's own chat page (needs a model: local or a hosted API key)" },
    ],
    found.claude ? 0 : found.codex ? 1 : found.desktop ? 2 : 3,
  );
  uses.push(how);
  if (how !== "chat" && (await confirm("Also set up the app's own chat page?", false))) uses.push("chat");
  const network = await choose(
    "Which network?",
    [
      { value: "sepolia", label: "Sepolia testnet: real test network, needs a little free test ETH from a faucet" },
      { value: "anvil", label: "Local Anvil chain: fake ETH on this computer, works offline (installs Foundry)" },
    ],
    saved?.network === "anvil" ? 1 : 0,
  );
  const raw = { uses, network };
  if (uses.includes("chat")) {
    // The same choices, labels and order as the setup page (MODELS, MODEL_LABELS), so the two cannot drift (#484).
    raw.model = await choose(
      "Which model for the chat page?",
      MODELS.map((value) => ({ value, label: MODEL_LABELS[value] })),
      Math.max(0, MODELS.indexOf(saved?.model ?? "ollama")),
    );
    // Ollama models already on this computer (#464), as the setup page offers: picking one skips the download.
    const have = raw.model === "ollama" ? installedOllamaModels() : [];
    if (have.length) {
      const current = saved?.localModel ?? DEFAULT_LOCAL_MODEL;
      const options = [
        { value: "", label: `${DEFAULT_LOCAL_MODEL}, the one ETHPS is tested with (downloaded if it is not here)` },
        ...have.filter((m) => m.name !== DEFAULT_LOCAL_MODEL).map((m) => ({ value: m.name, label: `${m.name} (${(m.sizeBytes / 1e9).toFixed(1)} GB, already here)` })),
      ];
      raw.localModel = await choose("Which local model?", options, Math.max(0, options.findIndex((o) => o.value === current)));
    }
    raw.documents = true; // always with chat (#512): it checks links and PDFs you share
  }
  return raw;
}

function printPlan(rows) {
  console.log("\nPlan:");
  for (const { c, status } of rows) {
    const mark = status.ok ? "✓" : c.optional ? "?" : "+";
    const note = status.ok ? status.detail : status.detail ? `${status.detail}, will set up` : "will set up";
    console.log(`  ${mark} ${c.label}${note ? `: ${note}` : ""}`);
  }
}

async function setup(flags) {
  const saved = readProfile();
  const fromFlags = flags.use !== undefined;
  if (!fromFlags && !interactive()) {
    console.error("./ethps setup needs answers. Run it in a terminal, or pass them as options, for example: ./ethps setup --use claude --network sepolia --yes");
    return 2;
  }
  const raw = fromFlags
    ? { uses: flags.use, network: flags.network, model: flags.model, localModel: flags["local-model"], documents: true }
    : await askProfile(saved);
  const checked = normalizeProfile(raw);
  if (!checked.ok) {
    for (const p of checked.problems) console.error(p);
    return 2;
  }
  const profile = checked.profile;
  if (profile.uses.includes("chat") && profile.model === "zkapi" && onWindows()) {
    console.error(NOT_ON_WINDOWS);
    return 2;
  }
  if (!flags.plan && !(await chooseTor(profile, flags, !fromFlags && interactive()))) return 2;
  const ctx = { profile, yes: Boolean(flags.yes), interactive: interactive() };
  const ids = componentsFor(profile, { download: isDownload(ROOT) });
  const rows = await evaluate(ids, ctx);
  printPlan(rows);
  const todo = rows.filter((r) => !r.status.ok);
  if (flags.plan) return 0;
  if (todo.length === 0) {
    writeProfile(profile, { finished: true });
    console.log("\nEverything is already set up.");
    printNext(profile, rows);
    return 0;
  }
  if (!ctx.yes && (!ctx.interactive || !(await confirm("\nSet up the items marked + now?")))) {
    console.log("Nothing was changed. Run ./ethps setup again when you are ready.");
    return 1;
  }
  writeProfile(profile, { finished: false });
  // Every row: a step that installs something (a new installed copy) can undo a later one that was fine.
  if (!(await installMissing(rows, ctx))) {
    console.log("\nSetup stopped here. Everything before this step is done and is skipped next time.");
    return 1;
  }
  writeProfile(profile, { finished: true });
  console.log("\nSetup finished.");
  printNext(profile, rows);
  return 0;
}

/**
 * "Hide your internet address?" (#511), as the setup page asks it: Tor on this computer becomes LLM_PROXY_URL.
 * Asked in a terminal, or `--tor` with options. Without Tor running, the answer from a terminal goes on directly
 * (Settings > System can switch later); `--tor` stops instead. Answering no clears only a Tor proxy, never one
 * the user set to something else. False: stop setup.
 */
async function chooseTor(profile, flags, ask) {
  if (!profile.uses.includes("chat")) return true;
  const current = readEnv().LLM_PROXY_URL ?? "";
  const ours = TOR_PORTS.map(torProxy).includes(current);
  const want = flags.tor ? true : ask ? await confirm("Hide your internet address with Tor? (Tor must be installed and running, or Tor Browser open)", Boolean(current)) : null;
  if (want === null) return true;
  if (!want) {
    if (ours) writeEnv({ LLM_PROXY_URL: "" });
    return true;
  }
  const found = await torPorts();
  if (found.length) {
    writeEnv({ LLM_PROXY_URL: torProxy(found[0]) });
    console.log(`ETHPS will go through Tor (port ${found[0]}${found[0] === 9150 ? ": keep Tor Browser open while you use ETHPS" : ""}).`);
    return true;
  }
  console.log("Tor is not running on this computer. Install Tor (torproject.org) and start it, or open Tor Browser, then run ./ethps setup again.");
  if (flags.tor) return false;
  console.log("Setup goes on with a direct connection; you can switch to Tor later in Settings > System.");
  return true;
}

function printNext(profile, rows) {
  const afters = rows.map((r) => r.c.after).filter(Boolean);
  console.log("\nNext:");
  for (const a of afters) console.log(`  - ${a}`);
  if (profile.uses.includes("chat")) console.log("  - Run ./ethps start to open the app's own chat page.");
  if (profile.network === "anvil") console.log("  - ./ethps start (or the first wallet request in Claude Code or Codex) starts the local chain and prints the test account to import into MetaMask.");
  else console.log("  - Get a little Sepolia test ETH for your MetaMask account: https://cloud.google.com/application/web3/faucet/ethereum/sepolia");
  console.log("  - Later: ./ethps update gets new versions (only when you run it), ./ethps doctor checks everything.");
}

/* ------------------------------------------------------------------ install */

/** Installs (or reuses) the read-only copy, then points the MCP clients of the saved setup at it. */
/**
 * `ethps uninstall` (#328). Asks what to keep, unless flags say it (or --yes takes the defaults: keep
 * settings, keep the model and tools). Removes as much as it can and lists what is left to do by hand.
 */
async function uninstallCommand(flags) {
  const ask = interactive() && !flags.yes;
  const list = (v) => (typeof v === "string" ? v.split(",").map((x) => x.trim()).filter(Boolean) : []);
  // --remove-settings (older): all three parts of your data. --remove-data=settings,contacts,chats: some of them.
  const allData = flags["remove-settings"] === true;
  const data = new Set(allData ? Object.keys(DATA_PARTS) : list(flags["remove-data"]));
  const bad = [...data].filter((d) => !(d in DATA_PARTS));
  if (bad.length) {
    console.error(`--remove-data takes ${Object.keys(DATA_PARTS).join(", ")} (comma-separated), not ${bad.join(", ")}.`);
    return 2;
  }
  // --remove-model: the model ETHPS uses. --remove-models=a,b: those. --remove-tools: all; --remove-tools=ollama,node: those.
  const models = new Set(list(flags["remove-models"]));
  let removeModel = flags["remove-model"] === true;
  const tools = new Set(flags["remove-tools"] === true ? TOOLS : list(flags["remove-tools"]));
  const askedFor = (name) => flags[name] !== undefined;
  if (ask) {
    console.log("This removes ETHPS from this computer: the installed copy, the ETHPS icon, and ETHPS's entries in Claude Code, Codex and Claude Desktop.");
    if (!allData && !askedFor("remove-data") && !askedFor("keep-settings")) {
      console.log("\nYour data. Anything you keep is picked up when you install ETHPS again.");
      const wallet = zkapiWalletWarning();
      for (const [id, label] of Object.entries(DATA_PARTS)) {
        if (id === "settings" && wallet) console.log(`  ${wallet}`);
        if (!(await confirm(`  Keep: ${label}?`, true))) data.add(id);
      }
    }
    if (!askedFor("remove-model") && !askedFor("remove-models")) {
      const installed = installedOllamaModels();
      if (installed.length) console.log("\nOllama models on this computer (other apps that use Ollama lose them too):");
      const chosen = readChoice("localModel");
      for (const m of installed) {
        const mark = m.name === chosen || m.name === `${chosen}:latest` ? ", the one ETHPS uses" : "";
        if (await confirm(`  Remove ${m.name} (${(m.sizeBytes / 1e9).toFixed(1)} GB${mark})?`, false)) models.add(m.name);
      }
    }
    if (!askedFor("remove-tools")) {
      const present = toolsPresent();
      const here = TOOLS.filter((t) => present[t]);
      if (here.length) console.log("\nTools ETHPS installed for you (never ones you installed yourself):");
      for (const t of here) if (await confirm(`  Remove ${TOOL_LABELS[t]}?`, false)) tools.add(t);
    }
    if (!(await confirm("\nUninstall ETHPS now?", false))) {
      console.log("Nothing was removed.");
      return 0;
    }
  } else if (!flags.yes) {
    console.error(
      "Run ./ethps uninstall in a terminal to answer its questions, or add --yes (keeps your data, models and tools). To remove more: --remove-data=settings,contacts,chats (or --remove-settings for all of it), --remove-model (the one ETHPS uses) or --remove-models=name,name, --remove-tools (all) or --remove-tools=ollama,foundry,uv,node.",
    );
    return 2;
  }
  if (data.has("settings") && !ask && zkapiWalletWarning()) console.log(`${zkapiWalletWarning()}\n`);
  const options = { removeSettings: data.has("settings"), removeContacts: data.has("contacts"), removeChats: data.has("chats"), removeModels: [...models], removeModel, removeTools: [...tools] };
  const keepSettings = data.size === 0;
  const result = await runUninstall(options, { stop: async () => (await stopInstance()) === 0 });
  for (const text of result.later ?? []) console.log(`\n${text}`);
  if (result.ok) {
    console.log(`\nETHPS is uninstalled.${keepSettings ? " Your data is kept: installing again picks it up." : ""}`);
    if (!readMarker(ROOT) || !readMarker(ROOT).data) console.log(`This folder (${ROOT}) was left alone: delete it yourself if you no longer need it.`);
    return 0;
  }
  console.log(`\nETHPS is uninstalled, except for these, which need doing by hand:\n${result.manual.map((m) => `  - ${m}`).join("\n")}`);
  return 1;
}

async function shortcutsCommand(flags) {
  if (flags.remove) {
    const removed = removeShortcuts();
    console.log(removed.length ? `Removed the ETHPS icon:\n${removed.map((p) => `  ${p}`).join("\n")}` : "There was no ETHPS icon to remove.");
    return 0;
  }
  const result = await writeShortcuts();
  if (!result.ok) {
    console.error(result.message);
    return 1;
  }
  console.log(`The ETHPS icon is ready:\n${result.paths.map((p) => `  ${p}`).join("\n")}\nClick it to start ETHPS and open the app.`);
  return 0;
}

async function install() {
  const checked = normalizeProfile(readProfile() ?? {});
  const profile = checked.ok ? checked.profile : { uses: [], network: "sepolia" };
  const ctx = { profile, yes: true, interactive: interactive() };
  const ids = ["installed-copy", ...MCP_USES.filter((u) => profile.uses.includes(u)).flatMap((u) => (u === "claude" ? ["claude-deny", "mcp-claude"] : [`mcp-${u}`]))];
  for (const id of ids) {
    const c = COMPONENTS[id];
    console.log(`\n→ ${c.label}`);
    if (!(await c.install(ctx))) {
      console.log(`  ${tick(false)} ${c.manual}`);
      return 1;
    }
    console.log(`  ${tick(true)} done`);
  }
  // The icon starts the installed copy, so it follows the new one.
  if (profile.uses.includes("chat")) {
    const c = COMPONENTS.shortcuts;
    console.log(`\n→ ${c.label}`);
    console.log((await c.install(ctx)) ? `  ${tick(true)} done` : `  ${c.manual}`);
  }
  const clients = MCP_USES.filter((u) => profile.uses.includes(u)).map((u) => USE_LABELS[u]);
  if (clients.length) console.log(`\nRestart ${clients.join(" and ")} (or type /reload-plugins in Claude Code) to use it.`);
  return 0;
}

/* ------------------------------------------------------------------ doctor */

async function doctor() {
  const profile = readProfile();
  const v = version();
  console.log(`ETHPS ${v.version} (${v.commit}, branch ${v.branch})`);
  const install = checkInstall(ROOT);
  if (install.problems.length) {
    console.log(`  ✗ ${installProblemMessage(install.problems, ROOT)}`);
    return 1;
  }
  if (!profile) {
    console.log("No setup found on this computer. Run ./ethps setup first.");
    return 1;
  }
  const checked = normalizeProfile(profile);
  if (!checked.ok) {
    console.log("Your saved setup could not be read. Run ./ethps setup again.");
    return 1;
  }
  const pr = checked.profile;
  console.log(`Setup: ${pr.uses.map((u) => USE_LABELS[u]).join(", ")} on ${pr.network}`);
  const options = [`--use ${pr.uses.join(",")}`, `--network ${pr.network}`];
  if (pr.uses.includes("chat")) options.push(`--model ${pr.model}`);
  console.log(`To set it up again: ./ethps setup ${options.join(" ")}\n`);
  const rows = await evaluate(componentsFor(checked.profile, { download: isDownload(ROOT) }), { profile: checked.profile, yes: false, interactive: false });
  let bad = 0;
  for (const { c, status } of rows) {
    console.log(`  ${status.ok ? "✓" : c.optional ? "?" : "✗"} ${c.label}${status.detail ? `: ${status.detail}` : ""}`);
    if (!status.ok) {
      console.log(`      ${c.manual}`);
      if (!c.optional) bad++;
    }
  }
  console.log(bad ? `\n${bad} item(s) need attention. Run ./ethps setup to fix what can be fixed automatically.` : "\nEverything your setup needs is there.");
  return bad ? 1 : 0;
}

/* ------------------------------------------------------------------ model and network */

/** The saved, checked profile, or null after saying what to do. */
function savedProfile() {
  const profile = readProfile();
  const checked = profile ? normalizeProfile(profile) : null;
  if (checked?.ok) return checked.profile;
  console.error("No setup found on this computer. Run ./ethps setup first.");
  return null;
}

async function modelCommand(args, flags) {
  const profile = savedProfile();
  if (!profile) return 1;
  if (!args[0]) {
    const { provider, name } = currentModel();
    console.log(`The chat page's model: ${provider}${name ? ` (${name})` : ""}.`);
    if (!profile.uses.includes("chat")) console.log("Your setup doesn't include the chat page, so this model isn't used. ./ethps setup adds it.");
    console.log("\nTo change it: ./ethps model <choice> [--name <model id>]");
    for (const m of MODELS) console.log(`  ${m.padEnd(11)} ${MODEL_LABELS[m]}`);
    return 0;
  }
  const result = await applyModel(profile, args[0], flags.name, { yes: Boolean(flags.yes), interactive: interactive() });
  if (!result.ok) {
    for (const p of result.problems) console.error(p);
    return 1;
  }
  const { provider, name } = currentModel();
  console.log(`\nThe chat page now uses ${provider}${name ? ` (${name})` : ""}.`);
  if (provider !== "ollama") console.log("Prompts now leave this computer. Use test data only.");
  return restartIfRunning(normalizeProfile(readProfile()).profile);
}

const ZKAPI_SCRIPTS = join(ROOT, "scripts", "zkapi-local");
const ZKAPI_LOCAL_URL = "http://127.0.0.1:8797/v1"; // where scripts/zkapi-local/up.sh starts the client
const ZKAPI_USAGE ="Usage: ./ethps zkapi <setup|up|down|status>";

/**
 * Why the local zkAPI test stack cannot run on this computer, or null (Linux x86-64). It is only built and
 * tested there: its containers reach each other and ETHPS over the host's network (`docker run --network
 * host`), which Docker Desktop on Windows and macOS does not give them by default, and setup downloads the
 * Linux x86-64 build of Foundry.
 */
export function zkapiPlatformProblem(platform = process.platform, arch = process.arch) {
  if (platform === "linux" && arch === "x64") return null;
  const where = { win32: "Windows", darwin: "macOS" }[platform] ?? `${platform} on ${arch}`;
  return [
    `The local zkAPI test stack only runs on Linux x86-64 with Docker. ${where} is not supported.`,
    "Its containers talk to each other and to ETHPS over the host's network (docker run --network host), which Docker Desktop does not provide by default, and setup downloads the Linux x86-64 build of Foundry.",
    "Everything else about the zkapi model works anywhere: model.provider = \"zkapi\" with a zkAPI client you run yourself. ./ethps zkapi status checks that client on any system.",
  ].join("\n");
}

/** `ethps zkapi`: the local zkAPI test stack (scripts/zkapi-local/README.md). Linux x86-64 with Docker only. */
export async function zkapiCommand(args) {
  const sub = args[0];
  if (!["setup", "up", "down", "status"].includes(sub ?? "")) {
    console.log(ZKAPI_USAGE);
    return sub ? 2 : 0;
  }
  if (sub !== "status") {
    const problem = zkapiPlatformProblem();
    if (problem) {
      console.error(problem);
      return 1;
    }
    return run("bash", [join(ZKAPI_SCRIPTS, `${sub}.sh`)]);
  }
  const running = capture("docker", ["ps", "--filter", "name=zkapi-", "--format", "{{.Names}}"]);
  console.log(running.ok ? `Containers: ${running.stdout.split(/\s+/).filter(Boolean).join(", ") || "none running"}.` : "Docker did not answer (is it installed and running?).");
  const { loadSettings } = await settingsModule();
  const settings = loadSettings();
  // Every client ETHPS uses: with Tor, routing and the intent judge may have their own (#298).
  let failed = 0;
  for (const client of await checkZkapiClients(settings)) {
    const which = client.lane === "chat" ? `The client at ${client.url}` : `${client.name} (${client.setting}) at ${client.url}`;
    if (!client.asked) {
      console.log(`${which} is on another machine and LLM_PROXY_URL is set, so it is not asked from here (that would show it this computer's address). The chat page checks it through your proxy.`);
      continue;
    }
    console.log(client.problem ? `${tick(false)} ${which}: ${client.problem}` : `${tick(true)} ${which} answers like an OpenAI-compatible server.`);
    if (!client.problem) continue;
    failed += 1;
    // The local stack's client is on 8797, not on the default address (8787).
    if (client.lane === "chat" && client.url !== ZKAPI_LOCAL_URL && !(await zkapiClientProblem(ZKAPI_LOCAL_URL))) {
      console.log(`  The local stack's client does answer at ${ZKAPI_LOCAL_URL}. Set model.zkapi.base_url to it in ethps.local.toml and restart ETHPS.`);
    }
  }
  return failed ? 1 : 0;
}

async function networkCommand(args, flags) {
  const profile = savedProfile();
  if (!profile) return 1;
  if (!args[0]) {
    console.log(`The network: ${profile.network}.`);
    console.log(`\nTo change it: ./ethps network <${NETWORKS.join("|")}>`);
    return 0;
  }
  const result = await applyNetwork(profile, args[0], { yes: Boolean(flags.yes), interactive: interactive() });
  if (!result.ok) {
    for (const p of result.problems) console.error(p);
    return 1;
  }
  const next = normalizeProfile(readProfile()).profile;
  console.log(`\nETHPS now uses ${next.network}. Switch MetaMask to the same network.`);
  const clients = next.uses.filter((u) => u !== "chat").map((u) => USE_LABELS[u]);
  if (clients.length) console.log(`Restart ${clients.join(" and ")} (in Claude Code: /reload-plugins) so their wallet page uses it.`);
  return restartIfRunning(next);
}

/* ------------------------------------------------------------------ update */

/** An installed copy or a download: the latest release, with gh (#163). Asks first unless --yes. */
async function releaseUpdate(flags) {
  const check = await checkForUpdate(ROOT);
  console.log(check.text);
  if (!check.canInstall) return check.ok ? 0 : 1;
  if (!flags.yes) {
    if (!interactive()) {
      console.log("Run ./ethps update --yes to install it.");
      return 0;
    }
    if (!(await confirm(`Download and install ETHPS ${check.latest} now?`))) return 0;
  }
  const result = await installUpdate(ROOT);
  console.log(result.text);
  return result.ok ? 0 : 1;
}

async function update(flags = {}) {
  // An installed copy may sit inside some other git repository (a home folder kept in git): check it first.
  if (readMarker(ROOT)) return releaseUpdate(flags);
  if (!capture("git", ["rev-parse", "--is-inside-work-tree"], { cwd: ROOT }).ok) {
    console.error("This folder is not a git clone, so ./ethps update cannot get new versions. Clone the repository again with git.");
    return 1;
  }
  const dirty = capture("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: ROOT }).stdout;
  if (dirty) {
    console.error("You have changed files in this clone, so nothing was updated. Commit or undo your changes (git status lists them), then run ./ethps update again.");
    return 1;
  }
  const before = capture("git", ["rev-parse", "HEAD"], { cwd: ROOT }).stdout;
  console.log(`Getting the latest version (from ${before.slice(0, 7)})…`);
  if ((await run("git", ["pull", "--ff-only"], { cwd: ROOT })) !== 0) {
    console.error("git pull did not finish, so nothing was updated. Read git's message above (often: no network, or your branch has its own commits), fix it, then run ./ethps update again.");
    return 1;
  }
  const after = capture("git", ["rev-parse", "HEAD"], { cwd: ROOT }).stdout;
  if (after === before) {
    console.log("You already have the latest version.");
    return 0;
  }
  // The rest runs in the new version of this script, so new update steps apply right away.
  return run(process.execPath, [join(ROOT, "scripts", "ethps", "cli.mjs"), "after-update", before, after], { cwd: ROOT, shell: false });
}

async function afterUpdate(before, after) {
  const log = capture("git", ["log", "--oneline", "--no-merges", `${before}..${after}`], { cwd: ROOT }).stdout.split("\n").filter(Boolean);
  console.log(`\nUpdated ${before.slice(0, 7)} → ${after.slice(0, 7)}. New in this version:`);
  for (const line of log.slice(0, 15)) console.log(`  ${line}`);
  if (log.length > 15) console.log(`  … and ${log.length - 15} more (git log ${before.slice(0, 7)}..${after.slice(0, 7)})`);
  const profile = readProfile();
  const checked = profile ? normalizeProfile(profile) : null;
  if (!checked?.ok) {
    console.log("\nNo setup found on this computer. Run ./ethps setup to install what you need.");
    return 0;
  }
  const changed = capture("git", ["diff", "--name-only", before, after], { cwd: ROOT }).stdout.split("\n").filter(Boolean);
  const { steps, notes } = updateStepsFor(changed, checked.profile);
  const ctx = { profile: checked.profile, yes: true, interactive: interactive() };
  for (const id of steps) {
    const c = COMPONENTS[id];
    console.log(`\n→ ${c.label}`);
    if (!(await c.install(ctx))) {
      console.log(`  ${tick(false)} ${c.manual}`);
      return 1;
    }
    console.log(`  ${tick(true)} done`);
  }
  // Something the new version needs that this computer does not have yet (a new component).
  const missingNow = (await evaluate(componentsFor(checked.profile), ctx)).filter((r) => !r.status.ok && !r.c.optional);
  if (missingNow.length) notes.push(`The new version needs more setup (${missingNow.map((r) => r.c.label).join(", ")}). Run ./ethps setup.`);
  if (!steps.length && !notes.length) console.log("\nNothing else to do.");
  for (const n of notes) console.log(`\n- ${n}`);
  return 0;
}

/* ------------------------------------------------------------------ main */

async function main(argv) {
  widenPath();
  // Output piped into a program that stopped reading (`./ethps status | head`): stop quietly.
  for (const stream of [process.stdout, process.stderr]) stream.on("error", (e) => e?.code === "EPIPE" && process.exit(process.exitCode ?? 0));
  const { command, flags, args } = parseArgs(argv);
  // A download has no JavaScript packages (#330): these commands run in the installed copy setup made.
  const target = commandTarget(command, ROOT, ethpsHome());
  if (target === "none") {
    console.error("ETHPS is not set up on this computer yet. Run ./ethps setup in this folder first (or double-click Install ETHPS).");
    return 1;
  }
  if (target) return spawnSync(process.execPath, [join(target, "scripts", "ethps", "cli.mjs"), ...argv], { stdio: "inherit" }).status ?? 1;
  switch (command) {
    case "setup-page": {
      // The Install ETHPS files run this: the setup in the browser (#164).
      const { runSetupPage } = await import("./setup-page.mjs");
      return runSetupPage();
    }
    case "setup":
      return setup(flags);
    case "start": {
      const install = checkInstall(ROOT);
      if (install.problems.length) {
        console.error(installProblemMessage(install.problems, ROOT));
        return 1;
      }
      const profile = readProfile();
      const checked = profile ? normalizeProfile(profile) : null;
      if (!checked?.ok) {
        console.error("No setup found on this computer. Run ./ethps setup first.");
        return 1;
      }
      // An installer's chat models are downloaded and checked here: never a chat server without its guardrail.
      if (checked.profile.uses.includes("chat") && !modelEnv(ROOT).ok) {
        // Missing or changed: download them again (checked against the read-only marker's hashes) before giving up.
        console.log("The chat page's models are missing or were changed: downloading them again…");
        const got = await downloadModels(ROOT);
        const models = modelEnv(ROOT);
        if (!models.ok) {
          console.error(got.ok ? models.message : got.text);
          return 1;
        }
      }
      // --supervisor: the detached instance `start --background` launches (not for people to type).
      if (flags.supervisor) return runInstance(checked.profile, { background: true });
      // A clone whose code changed since `./ethps install` (#330): Claude Code, Codex and Claude Desktop still
      // run the older installed copy, which is easy to forget while developing.
      if (!readMarker(ROOT) && checked.profile.uses.some((u) => MCP_USES.includes(u))) {
        const copy = await COMPONENTS["installed-copy"].check({ profile: checked.profile });
        if (!copy.ok) console.log(`Note: the installed copy that ${checked.profile.uses.filter((u) => MCP_USES.includes(u)).map((u) => USE_LABELS[u]).join(" and ")} run is ${copy.detail || "not current"}. Run ./ethps install to give them this folder's code.\n`);
      }
      return flags.background ? startBackground(checked.profile) : start(checked.profile);
    }
    case "stop":
      return stopInstance();
    case "uninstall":
      return uninstallCommand(flags);
    case "uninstall-page": {
      // The Uninstall ETHPS files run this: the uninstall in the browser, as the setup page.
      const { runUninstallPage } = await import("./uninstall-page.mjs");
      return runUninstallPage();
    }
    case "open": {
      const profile = readProfile();
      const checked = profile ? normalizeProfile(profile) : null;
      return openFromIcon(checked?.ok ? checked.profile : null);
    }
    case "shortcuts":
      return shortcutsCommand(flags);
    case "status":
      return status();
    case "model":
      return modelCommand(args, flags);
    case "network":
      return networkCommand(args, flags);
    case "install":
      return install();
    case "update":
      return update(flags);
    case "after-update":
      return afterUpdate(argv[1], argv[2]);
    case "doctor":
      return doctor();
    case "browser":
      return openTorBrowser({ browser: browserChoice(flags), setup: flags.setup === true });
    case "zkapi":
      return zkapiCommand(args);
    case "version": {
      const v = version();
      console.log(`ETHPS ${v.version} (${v.commit}, branch ${v.branch})`);
      return 0;
    }
    default:
      console.log(HELP);
      return command === "help" ? 0 : 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => {
      closePrompts();
      if (typeof code === "number") process.exitCode = code;
    })
    .catch((e) => {
      closePrompts();
      process.exitCode = 1;
      // A wrong ethps.toml value: its message names the setting and the fix. (The class itself is not
      // imported here: setup runs before the packages it needs are installed.)
      if (e?.name === "SettingsError") return console.error(e.message);
      // error-message-ok: an unexpected crash of the installer itself; the stack is what the team needs.
      console.error(`ETHPS stopped because of an unexpected problem. Run ./ethps doctor, and if it keeps happening, share this with the team: ${e instanceof Error ? e.stack : e}`);
    });
}
