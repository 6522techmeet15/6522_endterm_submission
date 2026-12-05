/* global console, process */
/**
 * `ethps uninstall` (#328): removes everything ETHPS set up on this computer, in the order that keeps each
 * step possible (stop what runs, then unregister from the assistants, then delete files). The same steps
 * run from the CLI, the "Uninstall ETHPS" files of a download, and Settings > System.
 *
 * Kept unless asked (normalizeOptions):
 *   - settings, contacts and chat history, each on its own (removeSettings, removeContacts, removeChats)
 *   - Ollama models, by name (removeModels), and each tool ETHPS installed for this user (removeTools:
 *     "ollama", "foundry", "uv", "node"), since other programs may use them
 * The zkAPI client ETHPS installed (<ETHPS home>/zkapi/) goes with the installed copies: it is part of the app.
 * Its wallet profile is part of the settings (.ethps-local), so removing those warns first (zkapiWalletWarning).
 * A git clone is never deleted, also when an installed copy keeps its data there: only its .ethps-local
 * and what it installed elsewhere.
 */
import { spawn } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { DATA_DIR, ethpsHome, LAYOUT } from "../../packages/shared/config/install.mjs";
import { COMPONENTS, localModelOnDisk, removeLocalModel } from "./components.mjs";
import { readChoice, readEnv } from "./config.mjs";
import { appDir, denyRules, pluginDir, removeCopy, removeCopyAsync } from "./install.mjs";
import { removeShortcuts } from "./shortcuts.mjs";
import { capture, IS_WINDOWS, ROOT, run, toolsDir, which } from "./system.mjs";

/** Claude Code's user settings file (CLAUDE_CONFIG_DIR, as Claude Code reads it). */
const claudeSettingsFile = (env = process.env) => join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json");

/** Claude Code's settings without ETHPS's deny rules; everything else is kept. Exported for tests. */
export function withoutDenyRules(settings, rules) {
  const deny = settings?.permissions?.deny;
  if (!Array.isArray(deny)) return settings;
  const kept = deny.filter((r) => !rules.includes(r));
  const permissions = { ...settings.permissions, deny: kept };
  if (!kept.length) delete permissions.deny;
  return { ...settings, permissions };
}

/** True when `path` is inside `dir` (or is it). */
const inside = (path, dir) => {
  const p = resolve(path);
  const d = resolve(dir);
  return p === d || p.startsWith(d + sep);
};

/** The links in ~/.local/bin that point into ETHPS's own Node (./ethps made them). */
function nodeLinks(home) {
  const bin = join(homedir(), ".local", "bin");
  if (IS_WINDOWS || !existsSync(bin)) return [];
  return ["node", "npm", "npx", "corepack"]
    .map((name) => join(bin, name))
    .filter((path) => {
      try {
        return lstatSync(path).isSymbolicLink() && inside(resolve(bin, readlinkSync(path)), home);
      } catch {
        return false;
      }
    });
}

/** ETHPS's own Node folders (node-v…) in its home. */
const nodeFolders = (home) => (existsSync(home) ? readdirSync(home).filter((n) => n.startsWith("node-v")).map((n) => join(home, n)) : []);

/** Where the document reader keeps its sandbox runtime and picture-reading data. */
const readerCache = () => join(homedir(), ".cache", "ethps");

/** Said when ETHPS's own Node runs the uninstall on Windows (removeAfterExit). */
export const NODE_LATER = "The Node.js that ETHPS installed is deleted once this uninstall closes: Windows cannot delete a program while it runs.";

/** A JScript string literal, ASCII only: Windows Script Host reads the file in the system's code page. */
const jsString = (s) => JSON.stringify(s).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/**
 * The script removeAfterExit runs (JScript, for Windows Script Host): waits for process `pid` to exit,
 * deletes `folder`, then `home` if that left it empty, then itself. Exported for tests.
 */
export function removeAfterExitScript(pid, folder, home) {
  return [
    "// ETHPS uninstall: deletes ETHPS's own Node.js once the uninstall that ran on it has exited.",
    `var pid = ${Number(pid)}, folder = ${jsString(folder)}, home = ${jsString(home)};`,
    'var fso = new ActiveXObject("Scripting.FileSystemObject");',
    'var wmi = GetObject("winmgmts:{impersonationLevel=impersonate}!\\\\\\\\.\\\\root\\\\cimv2");',
    "function running() {",
    '  try { return wmi.ExecQuery("SELECT ProcessId FROM Win32_Process WHERE ProcessId = " + pid).Count > 0; } catch (e) { return false; }',
    "}",
    "// Once a second, for up to 12 hours (the uninstall page closes after 30 minutes without use).",
    "for (var i = 0; i < 43200 && running(); i++) WScript.Sleep(1000);",
    "for (var tries = 0; tries < 10 && fso.FolderExists(folder); tries++) {",
    "  try { fso.DeleteFolder(folder, true); } catch (e) { WScript.Sleep(1000); }",
    "}",
    "try { var h = fso.GetFolder(home); if (h.Files.Count === 0 && h.SubFolders.Count === 0) fso.DeleteFolder(home, true); } catch (e) {}",
    "try { fso.DeleteFile(WScript.ScriptFullName, true); } catch (e) {}",
    "",
  ].join("\r\n");
}

/**
 * Windows cannot delete a program while it runs, and without a Node of the user's own, the uninstall runs
 * on ETHPS's (#342: it stopped part-way, leaving node.exe). Windows Script Host deletes `folder` once this
 * process has exited: it is no console program, so nothing opens a window. (A detached cmd.exe has no
 * console, and each program it started opened one: a window every second while it waited, #342.)
 */
function removeAfterExit(folder, home) {
  const script = join(tmpdir(), `ethps-remove-node-${process.pid}.js`);
  writeFileSync(script, removeAfterExitScript(process.pid, folder, home));
  const wscript = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "wscript.exe");
  const child = spawn(wscript, ["//B", "//NoLogo", "//E:JScript", script], { detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => {});
  child.unref();
}

/** The tools ETHPS may have installed for this user, as removeTools names them. */
export const TOOLS = ["ollama", "foundry", "uv", "node"];
export const TOOL_LABELS = { ollama: "Ollama", foundry: "Foundry (the local chain)", uv: "uv (installs Python for the chat server)", node: "Node.js" };

/** Which of TOOLS ETHPS installed for this user are still there (the questions list only those). */
export function toolsPresent(home = ethpsHome(), tools = toolsDir()) {
  return {
    ollama: existsSync(join(tools, "ollama")),
    foundry: existsSync(join(tools, "foundry")),
    uv: existsSync(join(tools, "uv")),
    node: existsSync(home) && readdirSync(home).some((n) => n.startsWith("node-v")),
  };
}

/**
 * Removing the settings deletes .ethps-local, where the zkAPI client keeps its wallet (zkapi-client.mjs profileDir).
 * That wallet may still hold a Sepolia test-ETH deposit, which is lost with it: the text to show first, or null.
 */
export function zkapiWalletWarning(data = DATA_DIR) {
  if (!existsSync(join(data, ".ethps-local", "zkapi-client", "profile"))) return null;
  return "Removing your settings also deletes the zkAPI client's wallet, and any Sepolia test ETH still in its deposit is lost. To keep it, withdraw it first in Settings > zkAPI, or keep your settings.";
}

/** The parts of the user's data, as remove* names them. */
export const DATA_PARTS = {
  settings: "Settings and saved API keys",
  contacts: "Contacts",
  chats: "Chat history, past activity and checked documents",
};

/** general.db's tables for each part (packages/agent/*_db.py). Settings also takes .env and .ethps-local. */
const TABLES = {
  settings: ["page_state", "private_words"],
  contacts: ["contacts", "contact_lists"],
  chats: ["chats", "chat_entries", "activity", "documents", "document_prompts", "document_crops"],
};

const MODEL_NAME = /^[a-z0-9][a-z0-9._/-]*(:[a-z0-9._-]+)?$/i;

/**
 * The options every caller may give, in one form (#464 follow-up). The older ones still work:
 * keepSettings false = all three data parts, removeModel = the chosen local model, removeTools true = all tools.
 */
export function normalizeOptions(raw = {}) {
  const allData = raw.keepSettings === false;
  const models = Array.isArray(raw.removeModels) ? raw.removeModels : [];
  const tools = raw.removeTools === true ? TOOLS : Array.isArray(raw.removeTools) ? raw.removeTools : [];
  return {
    removeSettings: allData || raw.removeSettings === true,
    removeContacts: allData || raw.removeContacts === true,
    removeChats: allData || raw.removeChats === true,
    removeModels: [...new Set([...models.map(String).filter((m) => MODEL_NAME.test(m)), ...(raw.removeModel === true ? ["(chosen)"] : [])])],
    removeTools: TOOLS.filter((t) => tools.includes(t)),
  };
}

/** Deletes `tables`' rows from the SQLite file at `file`, then compacts it so they are gone from disk too. */
export async function clearTables(file, tables) {
  if (!existsSync(file)) return true;
  let sqlite;
  try {
    sqlite = await import("node:sqlite");
  } catch {
    return `Delete ${file} by hand (this Node.js cannot open it: update to Node 22.5 or later).`;
  }
  const db = new sqlite.DatabaseSync(file);
  try {
    const present = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    for (const t of tables) if (present.has(t)) db.exec(`DELETE FROM "${t}"`);
    db.exec("VACUUM");
    return true;
  } finally {
    db.close();
  }
}

/**
 * The steps for these options, in order: [{ id, label, run }]. `run` resolves to true when done, a string
 * saying what to do by hand, or { later: text } when done but something goes only once the uninstall has
 * stopped. Exported so the page can list them first, and for tests.
 */
export function uninstallSteps(rawOptions = {}, { home = ethpsHome(), data = DATA_DIR, stop = async () => true } = {}) {
  const { removeSettings, removeContacts, removeChats, removeModels, removeTools } = normalizeOptions(rawOptions);
  const steps = [];
  const add = (id, label, fn) => steps.push({ id, label, run: fn });

  add("stop", "Stop ETHPS if it runs", stop);

  // Unregister first: each assistant must stop starting the code before it is deleted.
  for (const use of ["claude", "codex", "desktop"]) {
    const c = COMPONENTS[`mcp-${use}`];
    add(`mcp-${use}`, `Remove ETHPS from ${{ claude: "Claude Code", codex: "Codex", desktop: "Claude Desktop" }[use]}`, async () =>
      (await c.unregister()) || `Remove the "ethps" server from ${use === "desktop" ? "Claude Desktop's settings" : use} by hand.`,
    );
  }
  add("claude-marketplace", "Remove ETHPS's plugin list from Claude Code", async () => {
    if (!which("claude")) return true;
    const listed = capture("claude", ["plugin", "marketplace", "list"]);
    if (!listed.ok || !/\bhelloworld\b/.test(listed.stdout)) return true;
    return (await run("claude", ["plugin", "marketplace", "remove", "helloworld"])) === 0 || "Run: claude plugin marketplace remove helloworld";
  });
  add("claude-deny", "Remove ETHPS's rules from Claude Code's settings", async () => {
    const file = claudeSettingsFile();
    if (!existsSync(file)) return true;
    try {
      const settings = JSON.parse(readFileSync(file, "utf8"));
      const updated = withoutDenyRules(settings, denyRules(home));
      if (JSON.stringify(updated) === JSON.stringify(settings)) return true;
      copyFileSync(file, `${file}.bak`);
      writeFileSync(file, `${JSON.stringify(updated, null, 2)}\n`);
      return true;
    } catch {
      return `Remove these from "permissions" > "deny" in ${file}: ${denyRules(home).join(", ")}`;
    }
  });
  add("shortcuts", "Remove the ETHPS icon", async () => (removeShortcuts(), true));

  // Models go before Ollama: `ollama rm` needs Ollama.
  for (const picked of removeModels) {
    const chosen = picked === "(chosen)";
    add(`model:${picked}`, chosen ? "Remove the local model" : `Remove the model ${picked}`, async () => {
      const name = chosen ? readChoice("localModel") : picked;
      if (!name || !localModelOnDisk(name)) return true;
      return (await removeLocalModel(name)) || `Run: ollama rm ${name}`;
    });
  }

  add("installed-copy", "Remove the installed copies", async () => {
    const dir = appDir(home);
    if (!existsSync(dir)) return true;
    for (const name of readdirSync(dir)) {
      // Never the folder this runs from when it is a clone or a download (only installed copies live here).
      const path = join(dir, name);
      if (inside(ROOT, path)) continue; // the running copy: removed last, below
      await removeCopyAsync(path);
    }
    rmSync(join(home, LAYOUT.currentFile), { force: true });
    return true;
  });
  add("zkapi-client", "Remove the zkAPI client ETHPS installed", async () => (await rm(join(home, "zkapi"), { recursive: true, force: true, maxRetries: 3 }), true));
  add("plugin-files", "Remove the Claude Code plugin files", async () => (rmSync(pluginDir(home), { recursive: true, force: true }), true));
  add("reader-cache", "Remove the document reader's sandbox and picture data", async () => (rmSync(readerCache(), { recursive: true, force: true }), true));

  for (const tool of removeTools.filter((t) => t !== "node")) {
    add(`tool:${tool}`, `Remove the ${TOOL_LABELS[tool]} that ETHPS installed for you`, async () => {
      await rm(join(toolsDir(), tool), { recursive: true, force: true, maxRetries: 3 });
      return true;
    });
  }
  if (removeTools.includes("node")) {
    add("tool:node", "Remove the Node.js that ETHPS installed for you", async () => {
      await rm(join(toolsDir(), "corepack"), { recursive: true, force: true, maxRetries: 3 });
      for (const link of nodeLinks(home)) rmSync(link, { force: true });
      let later = false;
      for (const folder of nodeFolders(home)) {
        if (IS_WINDOWS && inside(process.execPath, folder)) {
          removeAfterExit(folder, home);
          later = true;
        } else {
          await rm(folder, { recursive: true, force: true, maxRetries: 3 });
        }
      }
      return later ? { later: NODE_LATER } : true;
    });
  }
  add("tools-folder", "Remove ETHPS's tools folder if it is empty", async () => {
    try {
      if (existsSync(toolsDir()) && !readdirSync(toolsDir()).length) rmSync(toolsDir(), { recursive: true });
    } catch {
      // Something is still in it: left alone.
    }
    return true;
  });

  if (removeSettings && removeContacts && removeChats) {
    add("data", "Remove your settings, contacts and chat history", async () => {
      // Only a data folder inside ETHPS's home is ETHPS's to delete whole (#358). Anywhere else it is a
      // clone: the one running, or the one an installed copy's marker names (set up from a clone, then
      // opened with the icon). Only ETHPS's own files there go; its code, .git and .env stay.
      if (inside(data, home) && resolve(data) !== resolve(home)) {
        if (existsSync(data)) rmSync(data, { recursive: true, force: true });
      } else {
        rmSync(join(data, ".ethps-local"), { recursive: true, force: true });
      }
      return true;
    });
  } else if (removeSettings || removeContacts || removeChats) {
    // Only some of it: the chosen tables of general.db (the chat server is stopped by now), and for settings
    // the data folder's .env and .ethps-local. A clone's .env stays, as above: it is part of the folder.
    const parts = [removeSettings && "settings", removeContacts && "contacts", removeChats && "chats"].filter(Boolean);
    add("data", `Remove your ${parts.map((p) => DATA_PARTS[p].toLowerCase()).join(", ")}`, async () => {
      const env = { ...readEnv(), ...process.env };
      const db = env.GENERAL_DB || env.CONTACTS_DB || join(data, "general.db");
      const cleared = await clearTables(db, parts.flatMap((p) => TABLES[p]));
      if (removeSettings) {
        rmSync(join(data, ".ethps-local"), { recursive: true, force: true });
        if (inside(data, home) && resolve(data) !== resolve(home)) rmSync(join(data, ".env"), { force: true });
      }
      return cleared;
    });
  }

  add("home", "Remove ETHPS's folder if it is empty", async () => {
    // The running installed copy (Linux, macOS) goes last: its files are already loaded.
    const running = existsSync(appDir(home)) ? readdirSync(appDir(home)).map((n) => join(appDir(home), n)).find((p) => inside(ROOT, p)) : null;
    if (running) removeCopy(running);
    try {
      if (existsSync(appDir(home)) && !readdirSync(appDir(home)).length) rmSync(appDir(home), { recursive: true });
      if (existsSync(home) && !readdirSync(home).length) rmSync(home, { recursive: true });
    } catch {
      // Something else of the user's is in it: left alone.
    }
    return true;
  });
  return steps;
}

/**
 * Runs the steps, telling `onStep(id, state, text)` about each ("running", then "done" or "manual").
 * A step that fails does not stop the others: uninstall removes as much as it can, then lists the rest.
 * Resolves to { ok, manual: [text] }, with `later: [text]` when something goes once it has stopped.
 */
export async function runUninstall(options, deps = {}, onStep = () => {}) {
  const manual = [];
  const later = [];
  for (const step of uninstallSteps(options, deps)) {
    console.log(`→ ${step.label}`);
    onStep(step.id, "running", "");
    let result;
    try {
      result = await step.run();
    } catch (e) {
      result = `${step.label} did not finish (${e?.code ?? e?.message ?? "error"}).`;
    }
    if (typeof result === "object" && result?.later) {
      later.push(result.later);
      onStep(step.id, "done", "");
    } else if (result === true) {
      onStep(step.id, "done", "");
    } else {
      console.log(`  ${result}`);
      manual.push(result);
      onStep(step.id, "manual", result);
    }
  }
  return { ok: manual.length === 0, manual, ...(later.length ? { later } : {}) };
}
