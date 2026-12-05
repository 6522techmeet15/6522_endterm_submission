import rules from "../../contracts/detection/detection-rules.json" with { type: "json" };
import { keySpans, phraseSpans, type Span } from "./secret-tokens.js";

/**
 * The secret checker: the first thing a prompt meets. A prompt holding a secret is blocked whole and
 * never saved, sent or logged. Rules are shared with the server's guardrail
 * (packages/agent/llm_guardrails/secret_detection.py) through packages/contracts/detection/detection-rules.json;
 * keys and seed phrases are found by content, not by layout (secret-tokens.ts). A key or phrase of the connected
 * wallet is also found when it is written in any other way, or spread over several messages (own-secret.ts).
 */

export type SecretKind = "private_key" | "seed_phrase" | "api_key" | "keystore";

const LOOKALIKES: Readonly<Record<string, string>> = rules.lookalikes;
const LOOKALIKE_CHARS = new RegExp(`[${Object.keys(LOOKALIKES).join("")}]`, "g");
/** A pattern only counts at the start of a token: "task-…" holds "sk-" but is not a key. */
const PATTERNS = rules.secretPatterns.map((p) => ({ kind: p.kind as SecretKind, re: new RegExp(`(?<![A-Za-z0-9_])(?:${p.pattern})`) }));

/** The text as detectors should see it: NFKC, format characters removed, look-alike letters made Latin. */
export function cleanForDetection(text: string): string {
  return text.normalize("NFKC").replace(/\p{Cf}/gu, "").replace(LOOKALIKE_CHARS, (ch) => LOOKALIKES[ch] ?? ch);
}

const PUBLIC_HASH_FIELDS = new Set(rules.publicHashes.fields);
const UNPROVEN_STATUSES = new Set(rules.publicHashes.unprovenStatuses);
const PUBLIC_HASH_VALUE = /^(?:sha256:)?(?:0x)?([0-9a-fA-F]{64})$/;
const NONE: ReadonlySet<string> = new Set();

/**
 * Adds to `found` every 64-hex value (lowercase, without 0x or sha256:) that a tool result holds in a hash field, as a
 * string or a list of strings ("transactionHashes"), at
 * any depth, except in an object whose status says the chain does not know the hash: get_transaction_status repeats
 * the hash it was asked about, so that is only the model's own argument. Same rule as the chat server
 * (secret_detection.collect_public_hashes), from the shared rules file.
 */
export function collectPublicHashes(value: unknown, found: Set<string>): Set<string> {
  if (Array.isArray(value)) for (const item of value) collectPublicHashes(item, found);
  else if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const unproven = UNPROVEN_STATUSES.has(record.status as string);
    for (const [key, item] of Object.entries(record)) {
      const values = typeof item === "string" ? [item] : Array.isArray(item) ? item : null;
      if (PUBLIC_HASH_FIELDS.has(key) && values && values.every((v) => typeof v === "string")) {
        if (unproven) continue;
        for (const one of values as string[]) {
          const match = PUBLIC_HASH_VALUE.exec(one);
          if (match) found.add((match[1] as string).toLowerCase());
        }
      } else collectPublicHashes(item, found);
    }
  }
  return found;
}

/** The text with each known public hash taken out, as the chat server does: what is left around one is still checked. */
function withoutKnown(text: string, knownPublic: ReadonlySet<string>): string {
  if (!knownPublic.size) return text;
  return text.replace(new RegExp([...knownPublic].sort((a, b) => b.length - a.length).join("|"), "gi"), "");
}

/**
 * The kind of the first secret in the text, or null. Never returns the secret itself. `knownPublic`: hashes this
 * chat's tool results reported (collectPublicHashes), which are not keys.
 */
export function findSecret(text: string, knownPublic: ReadonlySet<string> = NONE): SecretKind | null {
  const clean = withoutKnown(cleanForDetection(text), knownPublic);
  // Shaped secrets first: an OpenRouter key or a keystore holds 64 hex too, and the error should name it.
  for (const { kind, re } of PATTERNS) if (re.test(clean)) return kind;
  if (keySpans(clean).length) return "private_key";
  return phraseSpans(clean).length ? "seed_phrase" : null;
}

/**
 * The text with every secret findSecret looks for replaced by "[redacted]": shaped secrets, private keys (whole or
 * split) and seed phrases (with the whole run of list words they are in). For text that is kept, such as the saved
 * chat. A text holding one comes back cleaned for detection, as it was searched; any other comes back as it was.
 */
export function redactSecrets(text: string, knownPublic: ReadonlySet<string> = NONE): string {
  // Only known hashes in it: kept as written. Anything else found: redacted as before, the known hashes with it.
  if (knownPublic.size && !findSecret(text, knownPublic)) return text;
  const clean = cleanForDetection(text);
  const found = [...shapedSecrets(clean), ...keySpans(clean), ...phraseSpans(clean)].sort((a, b) => a.start - b.start);
  if (!found.length) return text;
  let out = "";
  let cursor = 0;
  for (const secret of found) {
    if (secret.start >= cursor) out += `${clean.slice(cursor, secret.start)}[redacted]`;
    cursor = Math.max(cursor, secret.end);
  }
  return out + clean.slice(cursor);
}

function whole(text: string, re: RegExp): Span[] {
  return [...text.matchAll(new RegExp(re.source, "g"))].map((m) => ({ start: m.index, end: m.index + m[0].length }));
}

/** API keys and keystores, to the end of the token they start ("sk-or-v1-…"). */
function shapedSecrets(text: string): Span[] {
  return PATTERNS.flatMap(({ re }) => whole(text, new RegExp(`${re.source}\\S*`)));
}

const NAMES: Record<SecretKind, string> = {
  private_key: "a private key",
  seed_phrase: "a recovery (seed) phrase",
  api_key: "an API key or access token",
  keystore: "a wallet keystore file",
};

/** The red error shown instead of a blocked prompt. It names the kind only, never the value. */
export function secretBlockedMessage(kind: SecretKind): string {
  return `Blocked: your message looks like it contains ${NAMES[kind]}. It was not sent to the assistant and nothing of it was saved. Never share private keys, recovery phrases or API keys with anyone.`;
}
