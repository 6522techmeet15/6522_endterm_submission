/* global process */
/**
 * Reads and writes the user's local settings for `ethps`.
 *
 * Secrets (tokens, API keys) always go to .env. Other choices (network, model) go to
 * ethps.local.toml when the repository has ethps.toml, and to .env otherwise: the environment variable
 * names below are read in both layouts, so a setup made before or after that change keeps working.
 *
 * These files live in the user data folder: the repository in a clone, and the folder its install marker
 * names in an installed copy (packages/shared/config/install.mjs), so the installed code can stay read-only.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DATA_DIR } from "../../packages/shared/config/install.mjs";
import { ROOT } from "./system.mjs";

const SCHEMA_FILE = join(ROOT, "packages", "shared", "config", "settings-schema.json");

/**
 * The folder for what `ethps` keeps about this computer (the saved setup, the running instance, the
 * start/stop log), inside the user data folder (DATA_DIR: the repository in a clone, outside the
 * read-only installed copy otherwise, #67).
 */
const DATA = join(DATA_DIR, ".ethps-local");

export const PATHS = {
  env: join(DATA_DIR, ".env"),
  envExample: join(ROOT, ".env.example"),
  toml: join(ROOT, "ethps.toml"),
  localToml: join(DATA_DIR, "ethps.local.toml"),
  data: DATA,
  profile: join(DATA, "profile.json"),
  /** The running instance (run-state.mjs). */
  state: join(DATA, "run.json"),
  /** Start and stop events only (run-state.mjs). */
  log: join(DATA, "ethps.log"),
};

/** Each choice: its environment variable and, in the ethps.toml layout, its table and key. */
export const CHOICES = {
  network: { env: "VITE_NETWORK", table: "network", key: "name" },
  provider: { env: "LLM_PROVIDER", table: "model", key: "provider" },
  model: { env: "LLM_MODEL", table: "model", key: "model" },
  localModel: { env: "LOCAL_MODEL_NAME", table: "model.local", key: "name" },
};

export const DEFAULT_LOCAL_MODEL = "qwen3:8b";
export const DEFAULT_OPENROUTER_MODEL = "openai/gpt-4o-mini";

/**
 * The settings loader (packages/shared/config/settings.mjs), imported only when this is called: it needs
 * the JavaScript packages, which `ethps setup` installs.
 */
export function settingsModule() {
  return import("../../packages/shared/config/settings.mjs");
}

/** ethps.toml's settings, as the servers read them (.env applied). */
export async function projectSettings() {
  return (await settingsModule()).loadSettings();
}

/**
 * The port `ports.<name>`, as the servers read it. A download (an unpacked release) has no JavaScript
 * packages: they go only into the installed copy, which setup makes after the steps that need a port
 * (Ollama, the local model). There the settings loader cannot load its TOML parser, so the port is read
 * here in the loader's order: the environment variable (the shell's, then .env), ethps.local.toml
 * (unless ETHPS_IGNORE_LOCAL_SETTINGS is set), ethps.toml.
 */
export async function projectPort(name) {
  try {
    return (await projectSettings())[`ports.${name}`];
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    return portWithoutPackages(name);
  }
}

/** `ports.<name>` read without the settings loader (projectPort). Exported for tests. */
export function portWithoutPackages(name, { env = process.env, dotEnv = readEnv(), files = [PATHS.localToml, PATHS.toml] } = {}) {
  const spec = JSON.parse(readFileSync(SCHEMA_FILE, "utf8")).settings[`ports.${name}`];
  for (const key of spec?.env ?? []) {
    const value = env[key] || dotEnv[key];
    if (value) return Number(value);
  }
  const ignoreLocal = ["1", "true", "yes", "on"].includes(String(env.ETHPS_IGNORE_LOCAL_SETTINGS ?? "").toLowerCase());
  for (const file of ignoreLocal ? files.slice(1) : files) {
    if (!existsSync(file)) continue;
    const value = getTomlInt(readFileSync(file, "utf8"), "ports", name);
    if (value !== undefined) return value;
  }
  throw new Error(`The port ports.${name} is not set in ethps.toml. Add it under [ports], then run setup again.`);
}

/* ------------------------------------------------------------------ .env */

/** KEY=VALUE pairs of a .env text. The first line for a key wins, as in the servers' loaders. */
export function parseEnv(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const i = line.indexOf("=");
    const key = line.slice(0, i).trim();
    if (!(key in out)) out[key] = line.slice(i + 1).trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

/** The .env text with these keys set in place; missing keys are appended under `header`. */
export function setEnvKeys(text, values, header = "# Written by ./ethps setup") {
  const lines = text === "" ? [] : text.split(/\r?\n/);
  if (lines.length && lines.at(-1) === "") lines.pop();
  const missing = [];
  for (const [key, value] of Object.entries(values)) {
    const i = lines.findIndex((l) => new RegExp(`^\\s*${key}\\s*=`).test(l));
    if (i >= 0) lines[i] = `${key}=${value}`;
    else missing.push(`${key}=${value}`);
  }
  if (missing.length) lines.push("", header, ...missing);
  return `${lines.join("\n")}\n`;
}

export function readEnv() {
  return existsSync(PATHS.env) ? parseEnv(readFileSync(PATHS.env, "utf8")) : {};
}

/** Sets keys in .env, creating it from .env.example first. The file is readable only by its owner. */
export function writeEnv(values) {
  const before = existsSync(PATHS.env) ? readFileSync(PATHS.env, "utf8") : existsSync(PATHS.envExample) ? readFileSync(PATHS.envExample, "utf8") : "";
  // A first install from a download: the data folder (<ETHPS home>/data) does not exist yet.
  mkdirSync(dirname(PATHS.env), { recursive: true });
  writeFileSync(PATHS.env, setEnvKeys(before, values), { mode: 0o600 });
  try {
    chmodSync(PATHS.env, 0o600);
  } catch {
    // Windows has no Unix modes; the file stays in the user's own clone.
  }
}

export const newToken = () => randomBytes(24).toString("base64url");

/** Where each hosted model's API key lives in .env. */
export const API_KEY_ENV = { openrouter: "LLM_API_KEY", anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY", gemini: "GEMINI_API_KEY" };
/** An OpenAI model id (gpt-…, or o1, o3 and the like), not another company's. */
export const isOpenAiModel = (id) => /^(gpt-|o\d)/.test(id);
/** An API key as pasted: printable ASCII, no spaces or line breaks (a line break would add a line to .env). */
export const API_KEY = /^[\x21-\x7e]{8,400}$/;

/**
 * Token pairs: the server's secret and the page's copy, which must match. DOCUMENT_STORE_TOKEN is
 * between two servers (the document reader stores documents in the chat server's general.db), so
 * both sides read the same key and the page never gets it.
 */
export const TOKEN_PAIRS = [
  ["CHAT_TOKEN", "VITE_CHAT_TOKEN"],
  ["READER_TOKEN", "VITE_READER_TOKEN"],
  ["DOCUMENT_STORE_TOKEN", "DOCUMENT_STORE_TOKEN"],
];

/** Values to write so every pair is filled and matching. Never changes a value already set. */
export function tokenValues(current, pairs = TOKEN_PAIRS, make = newToken) {
  const values = {};
  for (const [server, page] of pairs) {
    const value = current[server] || current[page] || make();
    if (current[server] !== value) values[server] = value;
    if (current[page] !== value) values[page] = value;
  }
  return values;
}

/* ------------------------------------------------------------------ ethps.local.toml */

const tomlString = (v) => `"${String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** The TOML text with `key = "value"` set inside `[table]`; the table is added at the end if missing. */
export function setTomlKey(text, table, key, value) {
  const lines = text === "" ? [] : text.split(/\r?\n/);
  if (lines.length && lines.at(-1) === "") lines.pop();
  const header = lines.findIndex((l) => l.trim() === `[${table}]`);
  if (header < 0) {
    if (lines.length) lines.push("");
    lines.push(`[${table}]`, `${key} = ${tomlString(value)}`);
    return `${lines.join("\n")}\n`;
  }
  let end = lines.length;
  for (let i = header + 1; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const at = lines.slice(header + 1, end).findIndex((l) => new RegExp(`^\\s*${key.replace(".", "\\.")}\\s*=`).test(l));
  if (at >= 0) lines[header + 1 + at] = `${key} = ${tomlString(value)}`;
  else lines.splice(header + 1, 0, `${key} = ${tomlString(value)}`);
  return `${lines.join("\n")}\n`;
}

/** The value of `key` in `[table]`, or undefined. Plain strings only, which is all `ethps` writes. */
export function getTomlKey(text, table, key) {
  let inTable = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      inTable = line === `[${table}]`;
      continue;
    }
    if (!inTable) continue;
    const m = line.match(new RegExp(`^${key.replace(".", "\\.")}\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"`));
    if (m) return m[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return undefined;
}

/** The whole number `key = 123` in `[table]`, or undefined. */
export function getTomlInt(text, table, key) {
  let inTable = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      inTable = line.replace(/\s+/g, "") === `[${table}]`;
      continue;
    }
    if (!inTable) continue;
    const m = line.match(new RegExp(`^${key}\\s*=\\s*(\\d+)\\s*(#.*)?$`));
    if (m) return Number(m[1]);
  }
  return undefined;
}

export const usesTomlLayout = () => existsSync(PATHS.toml);

/** Writes non-secret choices where this version of the app reads them. `choices`: { network: "anvil", ... }. */
export function writeChoices(choices) {
  const entries = Object.entries(choices).filter(([, v]) => v !== undefined);
  if (!entries.length) return;
  if (usesTomlLayout()) {
    let text = existsSync(PATHS.localToml) ? readFileSync(PATHS.localToml, "utf8") : "# Your own settings (gitignored). Written by ./ethps setup; edit freely.\n";
    for (const [name, value] of entries) text = setTomlKey(text, CHOICES[name].table, CHOICES[name].key, value);
    writeFileSync(PATHS.localToml, text);
    // A value in .env would still win over ethps.local.toml; keep them in step.
    const env = readEnv();
    const stale = Object.fromEntries(entries.filter(([name]) => CHOICES[name].env in env).map(([name, value]) => [CHOICES[name].env, value]));
    if (Object.keys(stale).length) writeEnv(stale);
  } else {
    writeEnv(Object.fromEntries(entries.map(([name, value]) => [CHOICES[name].env, value])));
  }
}

/** The effective value of a choice: .env first, then ethps.local.toml, then ethps.toml. */
export function readChoice(name) {
  const env = readEnv()[CHOICES[name].env];
  if (env) return env;
  for (const file of [PATHS.localToml, PATHS.toml]) {
    if (!existsSync(file)) continue;
    const v = getTomlKey(readFileSync(file, "utf8"), CHOICES[name].table, CHOICES[name].key);
    if (v) return v;
  }
  return undefined;
}

/* ------------------------------------------------------------------ profile */

export function readProfile() {
  try {
    return JSON.parse(readFileSync(PATHS.profile, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Saves the profile. `finished`: false while setup runs, then whether it got through every step, so the
 * setup page does not call a setup that stopped half way "already installed". Left out, it is not written.
 */
export function writeProfile(profile, { finished } = {}) {
  mkdirSync(dirname(PATHS.profile), { recursive: true });
  writeFileSync(PATHS.profile, `${JSON.stringify({ ...profile, finished, savedAt: new Date().toISOString() }, null, 2)}\n`);
}
