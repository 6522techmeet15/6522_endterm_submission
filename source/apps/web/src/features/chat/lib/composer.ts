/** The keys of a keydown that decide what Enter does in the chat box. */
export interface ComposerKey {
  key: string;
  shiftKey: boolean;
  isComposing: boolean;
}

/**
 * Enter sends the message; Shift+Enter is left to the textarea, which adds a new line.
 * Enter while an input method is composing (e.g. picking a CJK character) only confirms the
 * composition and never sends.
 */
export function isSendKey(event: ComposerKey): boolean {
  return event.key === "Enter" && !event.shiftKey && !event.isComposing;
}

/** A contact the @ list can offer. */
export interface MentionContact {
  readonly name: string;
  readonly address: string;
}

/** An "@query" being typed at the caret: where the @ is and what follows it so far. */
export interface MentionQuery {
  readonly start: number;
  readonly query: string;
}

/**
 * The "@query" that ends at the caret, or null. The @ must start the text or follow whitespace, so
 * an email address such as "me@example.com" does not open the list, and the query stops at a space.
 */
export function mentionAt(text: string, caret: number): MentionQuery | null {
  const before = text.slice(0, caret);
  const start = before.lastIndexOf("@");
  if (start < 0) return null;
  if (start > 0 && !/\s/.test(before.charAt(start - 1))) return null;
  const query = before.slice(start + 1);
  if (/[\s@]/.test(query)) return null;
  return { start, query };
}

/** Contacts whose name starts with the query, then those that contain it; case-insensitive. */
export function matchContacts<T extends MentionContact>(contacts: readonly T[], query: string): T[] {
  const q = query.toLowerCase();
  const starts = contacts.filter((c) => c.name.toLowerCase().startsWith(q));
  const contains = contacts.filter((c) => !starts.includes(c) && c.name.toLowerCase().includes(q));
  return [...starts, ...contains];
}

/**
 * Replaces the "@query" with the contact's plain name (no @: the address book matches names exactly)
 * and a following space, unless one is already there. Returns the new text and caret.
 */
export function applyMention(text: string, mention: MentionQuery, caret: number, name: string): { text: string; caret: number } {
  const after = text.slice(caret);
  const insert = /^\s/.test(after) ? name : `${name} `;
  const next = text.slice(0, mention.start) + insert + after;
  return { text: next, caret: mention.start + insert.length };
}

/** One piece of a message for the intent layer: typed by the user, or pasted (someone else's words). */
export interface ComposerPart {
  readonly text: string;
  readonly origin: "typed" | "pasted";
}

const ADDRESS = /0x[0-9a-fA-F]{40}/g;

/**
 * The message split into what the user typed and what they pasted (an email, a chat message), so an
 * address in pasted text never counts as typed. A paste found unchanged in the message is marked
 * exactly. One edited after pasting is matched by what is left of it: each message line found inside
 * it, and each address it holds. `pastes` are the texts the box received, in any order.
 */
export function pastedParts(text: string, pastes: readonly string[]): ComposerPart[] {
  const ranges: [number, number][] = [];
  const free = (start: number, end: number) => ranges.every(([s, e]) => end <= s || start >= e);
  const mark = (needle: string, haystack = text, from = 0): boolean => {
    for (let at = haystack.indexOf(needle, from); at >= 0; at = haystack.indexOf(needle, at + 1)) {
      if (free(at, at + needle.length)) return ranges.push([at, at + needle.length]) > 0;
    }
    return false;
  };
  for (const raw of pastes) {
    const paste = raw.replace(/\r\n?/g, "\n").trim();
    if (!paste || mark(paste)) continue;
    let offset = 0;
    for (const line of text.split("\n")) {
      const t = line.trim();
      if (t && paste.includes(t)) mark(t, text, offset);
      offset += line.length + 1;
    }
    const lower = paste.toLowerCase();
    for (const m of text.matchAll(ADDRESS)) {
      if (lower.includes(m[0].toLowerCase()) && free(m.index, m.index + m[0].length)) ranges.push([m.index, m.index + m[0].length]);
    }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const parts: ComposerPart[] = [];
  let pos = 0;
  for (const [s, e] of ranges) {
    if (s > pos) parts.push({ text: text.slice(pos, s), origin: "typed" });
    parts.push({ text: text.slice(s, e), origin: "pasted" });
    pos = e;
  }
  if (pos < text.length) parts.push({ text: text.slice(pos), origin: "typed" });
  return parts;
}
