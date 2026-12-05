/* global process, URL */
// ETHPS settings for Node (Vite, scripts, tests): ethps.toml at the repository root, read the same way
// as the Python loader (packages/agent/agent_core/settings.py). Plain JavaScript so `node` can run it
// without a TypeScript step (vite.config.ts loads it); types are in settings.d.mts.
//
// Which value wins, highest first: an environment variable named in the schema (the shell's, then the
// .env in the user data folder, as the Python servers read it; an empty one counts as unset), ethps.local.toml
// in the user data folder (skipped when ETHPS_IGNORE_LOCAL_SETTINGS=1), ethps.toml. The user data folder is
// the repository in a clone, and the one the install marker names in an installed copy (install.mjs). A text value may
// name a port as {ports.NAME}. Every value is checked against settings-schema.json; a wrong one throws
// SettingsError naming the setting and the fix.
// The browser never reads these files: vite.config.ts passes it pageSettings() only.

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { parse, TomlError } from "smol-toml";
import { DATA_DIR } from "./install.mjs";

export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
export const SCHEMA_FILE = fileURLToPath(new URL("./settings-schema.json", import.meta.url));
export const IGNORE_LOCAL_ENV = "ETHPS_IGNORE_LOCAL_SETTINGS";
/** Where .env and ethps.local.toml are: the repository in a clone, outside the installed copy otherwise. */
export { DATA_DIR };

const SECRET_NAME = /(token|secret|password|passwd|api_?key|private|mnemonic|seed|(^|_)key$)/;
const TRUE = ["1", "true", "yes", "on"];
const FALSE = ["0", "false", "no", "off"];
const FIX = "Fix it in ethps.toml or ethps.local.toml (or the environment variable), then restart.";
const TEXT_TYPES = ["string", "url", "url_list"];
const PORT_REF = /\{(ports\.[a-z_]+)\}/g;

export class SettingsError extends Error {
  constructor(message) {
    super(message);
    this.name = "SettingsError";
  }
}

let cachedSchema;
export function schema() {
  cachedSchema ??= withListedEnums(JSON.parse(readFileSync(SCHEMA_FILE, "utf8")));
  return cachedSchema;
}

/**
 * A spec's "enum_from": "path#key" (path from the repository root) allows the keys of that file's
 * object `key`: network.name allows every network in packages/contracts/networks/networks.json.
 */
function withListedEnums(parsed) {
  for (const spec of Object.values(parsed.settings)) {
    if (!spec.enum_from) continue;
    const [file, key] = spec.enum_from.split("#");
    spec.enum = Object.keys(JSON.parse(readFileSync(join(REPO_ROOT, file), "utf8"))[key]);
  }
  return parsed;
}

function flatten(table, prefix = "", out = {}) {
  for (const [key, value] of Object.entries(table)) {
    const dotted = `${prefix}${key}`;
    if (value && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date)) flatten(value, `${dotted}.`, out);
    else out[dotted] = value;
  }
  return out;
}

function readToml(path, name) {
  let raw;
  try {
    raw = parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (error instanceof TomlError) throw new SettingsError(`${name} is not valid TOML (line ${error.line}). Fix the file, then restart.`);
    throw error;
  }
  const values = flatten(raw);
  const specs = schema().settings;
  for (const key of Object.keys(values)) {
    if (key in specs) continue; // the schema's own names are vetted (model.max_tokens is not a secret)
    if (SECRET_NAME.test(key.split(".").at(-1))) {
      throw new SettingsError(`${name}: ${key} looks like a secret, and secrets go only in .env (see .env.example). Remove it from the file, then restart.`);
    }
    throw new SettingsError(`${name}: ${key} is not a setting. Check the spelling against ethps.toml, then restart.`);
  }
  return values;
}

const fail = (where, why) => new SettingsError(`${where} ${why}. ${FIX}`);

/** A text value (or list of them) with each {ports.NAME} replaced by that port. Other types are returned as they are. */
function withPorts(key, value, where, ports) {
  if (!TEXT_TYPES.includes(schema().settings[key].type)) return value;
  const fill = (text) =>
    typeof text !== "string"
      ? text
      : text.replace(PORT_REF, (ref, port) => {
          if (!(port in ports)) throw fail(where, `names ${ref}, which is not a port; use one of ${Object.keys(ports).map((k) => `{${k}}`).join(", ")}`);
          return String(ports[port]);
        });
  return Array.isArray(value) ? value.map(fill) : fill(value);
}

/** A decimal string as a fixed-point bigint (18 places), or null when it is not a plain number. */
function scaled(text) {
  const m = /^(\d+)(?:\.(\d{1,18}))?$/.exec(text);
  return m ? BigInt(m[1]) * 10n ** 18n + BigInt((m[2] ?? "").padEnd(18, "0")) : null;
}

function checkUrl(value, where, spec) {
  const text = value.trim();
  if (text === "" && spec.empty) return text;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    parsed = null;
  }
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.host) {
    throw fail(where, `must be a full http:// or https:// address, not '${text}'`);
  }
  return text;
}

function check(key, value, where) {
  const spec = schema().settings[key];
  switch (spec.type) {
    case "bool":
      if (typeof value !== "boolean") throw fail(where, "must be true or false");
      return value;
    case "bool_or_auto":
      if (typeof value === "boolean" || value === null) return value;
      if (value === "auto") return null;
      throw fail(where, 'must be true, false or "auto"');
    case "int":
      if (typeof value !== "number" || !Number.isInteger(value)) throw fail(where, "must be a whole number");
      if (value < spec.min || value > spec.max) throw fail(where, `must be between ${spec.min} and ${spec.max}, not ${value}`);
      return value;
    case "decimal": {
      const text = typeof value === "string" ? value.trim() : null;
      const n = text === null ? null : scaled(text);
      if (n === null) throw fail(where, 'must be a number written as text, for example "1.5"');
      if (n < scaled(spec.min) || n > scaled(spec.max)) throw fail(where, `must be between ${spec.min} and ${spec.max}, not ${text}`);
      return text;
    }
    case "string":
    case "url": {
      if (typeof value !== "string") throw fail(where, "must be text in quotes");
      const text = spec.lower ? value.trim().toLowerCase() : value.trim();
      if (spec.enum && !spec.enum.includes(text)) throw fail(where, `must be one of ${spec.enum.map((v) => `'${v}'`).join(", ")}, not '${text}'`);
      return spec.type === "url" ? checkUrl(text, where, spec) : text;
    }
    case "int_list":
      if (!Array.isArray(value) || !value.every((v) => typeof v === "number" && Number.isInteger(v))) throw fail(where, "must be a list of whole numbers, for example [8010, 8020]");
      if (value.some((v) => v < spec.min || v > spec.max)) throw fail(where, `must list numbers between ${spec.min} and ${spec.max}, not [${value.join(", ")}]`);
      return value;
    case "url_list": {
      if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) throw fail(where, 'must be a list of addresses, for example ["http://localhost:5173"]');
      const items = value.map((v) => v.trim().replace(/\/+$/, "")).filter((v) => v !== "");
      if (items.length < (spec.min_items ?? 0)) throw fail(where, "must list at least one address");
      if (items.some((v) => v === "*" || v === "null")) throw fail(where, 'must list exact addresses, not "*" or "null"');
      return items.map((v) => checkUrl(v, where, spec));
    }
    default:
      // error-message-ok: a broken schema file is a developer's mistake, caught by the tests
      throw new SettingsError(`settings-schema.json: ${key} has an unknown type '${spec.type}'.`);
  }
}

function fromEnv(key, raw, name) {
  const spec = schema().settings[key];
  const where = `${name} (environment variable)`;
  const text = raw.trim();
  const lower = text.toLowerCase();
  switch (spec.type) {
    case "bool":
      return TRUE.includes(lower); // anything else is off, as before
    case "bool_or_auto":
      if (TRUE.includes(lower)) return true;
      if (FALSE.includes(lower)) return false;
      if (lower === "auto") return null;
      throw fail(where, `must be true, false or auto, not '${raw}'`);
    case "int": {
      if (!/^-?\d+$/.test(text)) throw fail(where, `must be a whole number, not '${raw}'`);
      return check(key, Number(text), where);
    }
    case "url_list":
      return check(key, text.split(","), where);
    default:
      return check(key, text, where);
  }
}

/** KEY=VALUE pairs of the data folder's .env, read like the Python loader's load_dotenv: the first line for a key wins. */
export function readDotenv(data) {
  const path = join(data, ".env");
  const out = {};
  if (!existsSync(path)) return out;
  for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    const i = line.indexOf("=");
    if (!line || line.startsWith("#") || i < 0) continue;
    out[line.slice(0, i).trim()] ??= line.slice(i + 1).trim().replace(/^["']+|["']+$/g, "");
  }
  return out;
}

const fileCache = new Map();

function fileValues(root, data, ignoreLocal) {
  const cacheKey = `${root}\0${data}\0${ignoreLocal}`;
  const cached = fileCache.get(cacheKey);
  if (cached) return cached;
  const base = join(root, "ethps.toml");
  if (!existsSync(base)) throw new SettingsError(`ethps.toml is missing from ${root}. Restore it from git, then restart.`);
  const values = readToml(base, "ethps.toml");
  const specs = schema().settings;
  const missing = Object.keys(specs).filter((k) => !(k in values)).sort();
  if (missing.length) throw new SettingsError(`ethps.toml is missing ${missing.join(", ")}. Restore them from git, then restart.`);
  const sources = Object.fromEntries(Object.keys(values).map((k) => [k, "ethps.toml"]));
  const local = join(data, "ethps.local.toml");
  if (!ignoreLocal && existsSync(local)) {
    for (const [k, v] of Object.entries(readToml(local, "ethps.local.toml"))) {
      values[k] = v;
      sources[k] = "ethps.local.toml";
    }
  }
  const files = { values, sources };
  fileCache.set(cacheKey, files);
  return files;
}

function crossChecks(values) {
  for (const rule of schema().checks ?? []) {
    if (rule.distinct) {
      const owner = new Map(); // value -> the first key that has it
      for (const [key, value] of Object.entries(values)) {
        const group = rule.distinct.find((g) => key.startsWith(`${g}.`));
        if (!group) continue;
        for (const item of [value].flat()) {
          const first = owner.get(item);
          if (first === undefined) owner.set(item, key);
          else if (first.slice(first.indexOf(".")) !== key.slice(group.length)) {
            throw new SettingsError(`${rule.message}: ${first} and ${key} are both ${item}. ${FIX}`);
          }
        }
      }
    } else if (scaled(values[rule.smaller]) > scaled(values[rule.larger])) throw new SettingsError(`${rule.message}. ${FIX}`);
  }
}

/**
 * Every setting, resolved and checked, as a flat object keyed by dotted name ("ports.chat_server").
 * Decimals stay strings ("1.5"). Throws SettingsError on the first problem.
 */
export function loadSettings(options = {}) {
  const root = options.root ?? REPO_ROOT;
  // A test that gives `root` keeps its own .env and ethps.local.toml there.
  const data = options.dataDir ?? (options.root ? root : DATA_DIR);
  const env = options.env ?? { ...readDotenv(data), ...process.env };
  // vitest.config.ts sets ETHPS_IGNORE_LOCAL_SETTINGS=1 in the process, so tests never read a developer's file.
  const ignoreLocal = options.ignoreLocal ?? (env[IGNORE_LOCAL_ENV] === "1" || process.env[IGNORE_LOCAL_ENV] === "1");
  const files = fileValues(root, data, ignoreLocal);
  const specs = schema().settings;
  const resolve = (key, ports) => {
    const name = (specs[key].env ?? []).find((n) => typeof env[n] === "string" && env[n].trim() !== "");
    const where = name ? `${name} (environment variable)` : `${files.sources[key]}: ${key}`;
    const raw = withPorts(key, name ? env[name] : files.values[key], where, ports);
    return name ? fromEnv(key, raw, name) : check(key, raw, where);
  };
  // The ports first: other settings may name them.
  const ports = Object.fromEntries(Object.keys(specs).filter((k) => k.startsWith("ports.")).map((k) => [k, resolve(k, {})]));
  const out = Object.fromEntries(Object.keys(specs).map((k) => [k, k in ports ? ports[k] : resolve(k, ports)]));
  crossChecks(out);
  return out;
}

/** Only the settings the demo page may see (schema "page": true). None of them is a secret. */
export function pageSettings(all) {
  return Object.fromEntries(Object.entries(schema().settings).filter(([, s]) => s.page).map(([k]) => [k, all[k]]));
}

/**
 * The ports a launcher may give a service ("chat_server"), in the order to try them: its [ports] entry,
 * then its [fallback_ports].
 */
export function portChoices(settings, service) {
  return [...new Set([settings[`ports.${service}`], ...settings[`fallback_ports.${service}`]])];
}

/** The environment that starts servers on these ports, e.g. { chat_server: 8010 } -> { ETHPS_CHAT_PORT: "8010" }. */
export function portOverrides(ports) {
  return Object.fromEntries(Object.entries(ports).map(([service, port]) => [schema().settings[`ports.${service}`].env[0], String(port)]));
}

/** Clears the parsed-file cache (tests). */
export function clearSettingsCache() {
  fileCache.clear();
}
