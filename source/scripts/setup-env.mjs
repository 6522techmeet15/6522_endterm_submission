/* global process, console */
/**
 * Creates .env from .env.example and fills in the required tokens.
 *
 *   pnpm setup:env
 *
 * Safe to run again: it never changes a value that is already set. If only one side of a pair is set
 * (CHAT_TOKEN / VITE_CHAT_TOKEN, READER_TOKEN / VITE_READER_TOKEN), the other side gets the same value.
 * DOCUMENT_STORE_TOKEN is shared by the document reader and the chat server; the page never gets it.
 *
 * No dependencies: Node 20 or later.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "./ethps/config.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** ETHPS_SETUP_ENV_FILE: write somewhere else (tests). */
const ENV_FILE = process.env.ETHPS_SETUP_ENV_FILE ?? join(ROOT, ".env");
const EXAMPLE_FILE = join(ROOT, ".env.example");

/** Each pair: the server's secret and the page's copy, which must match (a server-to-server token names one key twice). */
export const TOKEN_PAIRS = [
  ["CHAT_TOKEN", "VITE_CHAT_TOKEN"],
  ["READER_TOKEN", "VITE_READER_TOKEN"],
  ["DOCUMENT_STORE_TOKEN", "DOCUMENT_STORE_TOKEN"],
];

export function newToken() {
  return randomBytes(24).toString("base64url");
}

/**
 * The .env text with every token pair filled in, and the names of the keys it set.
 * An empty KEY= line is filled in place; a missing key is appended.
 */
export function fillTokens(text, makeToken = newToken) {
  const lines = text === "" ? [] : text.split(/\r?\n/);
  if (lines.length && lines.at(-1) === "") lines.pop();
  const current = parseEnv(text);
  const values = {};
  for (const [server, page] of TOKEN_PAIRS) {
    const value = current[server] || current[page] || makeToken();
    if (current[server] !== value) values[server] = value;
    if (current[page] !== value) values[page] = value;
  }
  const missing = [];
  for (const [key, value] of Object.entries(values)) {
    const i = lines.findIndex((l) => new RegExp(`^\\s*${key}\\s*=`).test(l));
    if (i >= 0) lines[i] = `${key}=${value}`;
    else missing.push(`${key}=${value}`);
  }
  if (missing.length) lines.push("", "# Tokens (written by pnpm setup:env)", ...missing);
  return { text: `${lines.join("\n")}\n`, set: Object.keys(values) };
}

function main() {
  const created = !existsSync(ENV_FILE);
  const before = created ? readFileSync(EXAMPLE_FILE, "utf8") : readFileSync(ENV_FILE, "utf8");
  const { text, set } = fillTokens(before);
  if (created || set.length) writeFileSync(ENV_FILE, text, { mode: 0o600 });
  if (created) console.log(`Created ${ENV_FILE} from .env.example.`);
  console.log(set.length ? `Filled in: ${set.join(", ")}.` : "All tokens were already set; nothing changed.");
  console.log("Next: pnpm chat:server and pnpm dev:web.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}
