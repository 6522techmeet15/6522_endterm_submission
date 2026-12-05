import { RECORDS } from "@/lib/config";

/**
 * Words the user always wants hidden from a hosted model (a family name, an employer, a city), set in
 * Settings > Private words. The chat server keeps them in general.db and hides each one as "[PRIVATE]"
 * wherever a hosted model would read it (packages/agent/private_words_db.py). Only the Settings form
 * writes them; no agent tool can.
 */
export const MAX_PRIVATE_WORDS = 100;
export const MAX_PRIVATE_WORD_LENGTH = 40;

export type PrivateWordsInput = { readonly ok: true; readonly words: string[] } | { readonly ok: false; readonly message: string };

/**
 * What the user typed, one word or phrase per line or separated by commas. `reserved` are the words the
 * assistant must read to do anything (currencies, token symbols): hiding them would break requests.
 */
export function parsePrivateWords(text: string, reserved: readonly string[] = []): PrivateWordsInput {
  const seen = new Set<string>();
  const words = text
    .split(/[\n,]/)
    .map((w) => w.trim().replace(/\s+/g, " "))
    .filter((w) => w && !seen.has(w.toLowerCase()) && seen.add(w.toLowerCase()));
  if (words.length > MAX_PRIVATE_WORDS) return { ok: false, message: `Keep at most ${MAX_PRIVATE_WORDS} words.` };
  const problem = words.map((w) => wordProblem(w, reserved)).find((p) => p !== null);
  return problem ? { ok: false, message: problem } : { ok: true, words };
}

function wordProblem(word: string, reserved: readonly string[]): string | null {
  if (word.length > MAX_PRIVATE_WORD_LENGTH) return `"${word.slice(0, 20)}…" is longer than ${MAX_PRIVATE_WORD_LENGTH} characters. Shorten it.`;
  if (word.length < 2 || !/\p{L}/u.test(word)) return `"${word}" needs at least two characters, including a letter.`;
  const key = word.toLowerCase();
  if ([...RECORDS.contact.reservedNames, ...reserved].some((r) => r.toLowerCase() === key)) {
    return `"${word}" is a word the assistant must read to work (a currency, a token, or a word like "me"), so it cannot be hidden. Remove it.`;
  }
  return null;
}

export interface PrivateWordsRemote {
  load(): Promise<string[]>;
  save(words: readonly string[]): Promise<void>;
}

/** The chat server's /private-words, with the page's chat token. */
export function httpPrivateWords(url: string, token: string, fetchImpl: typeof fetch = fetch): PrivateWordsRemote {
  const headers: Record<string, string> = token ? { "X-Chat-Token": token } : {};
  return {
    async load() {
      const response = await fetchImpl(url, { headers });
      // error-message-ok: caught by the Private words tab, which shows its own message
      if (!response.ok) throw new Error(`private words answered ${response.status}`);
      const body = (await response.json()) as { words?: unknown };
      return Array.isArray(body.words) ? body.words.filter((w): w is string => typeof w === "string") : [];
    },
    async save(words) {
      const response = await fetchImpl(url, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ words }) });
      // error-message-ok: caught by the Private words tab, which shows its own message
      if (!response.ok) throw new Error(`private words answered ${response.status}`);
    },
  };
}
