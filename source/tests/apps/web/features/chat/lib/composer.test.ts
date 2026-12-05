import { describe, expect, it } from "vitest";
import { applyMention, isSendKey, matchContacts, mentionAt, pastedParts } from "@/features/chat/lib/composer";

const key = (key: string, shiftKey = false, isComposing = false) => ({ key, shiftKey, isComposing });

describe("isSendKey", () => {
  it("sends on Enter", () => {
    expect(isSendKey(key("Enter"))).toBe(true);
  });

  it("does not send on Shift+Enter, which adds a new line", () => {
    expect(isSendKey(key("Enter", true))).toBe(false);
  });

  it("does not send while an input method is composing", () => {
    expect(isSendKey(key("Enter", false, true))).toBe(false);
  });

  it("does not send on other keys", () => {
    expect(isSendKey(key("a"))).toBe(false);
    expect(isSendKey(key("Tab", true))).toBe(false);
  });
});

describe("mentionAt", () => {
  it("finds an @ at the start or after a space, with what follows it", () => {
    expect(mentionAt("@", 1)).toEqual({ start: 0, query: "" });
    expect(mentionAt("send 1 ETH to @ra", 17)).toEqual({ start: 14, query: "ra" });
  });

  it("ignores an @ inside a word, such as an email address", () => {
    expect(mentionAt("mail me@example", 15)).toBeNull();
  });

  it("closes once a space follows the query, and needs an @ before the caret", () => {
    expect(mentionAt("@rahul ", 7)).toBeNull();
    expect(mentionAt("hello", 5)).toBeNull();
    expect(mentionAt("@ra and more", 3)).toEqual({ start: 0, query: "ra" });
  });
});

describe("matchContacts", () => {
  const contacts = [
    { name: "Rahul", address: "0x1" },
    { name: "Priya", address: "0x2" },
    { name: "Arya", address: "0x3" },
  ];

  it("lists every contact for an empty query", () => {
    expect(matchContacts(contacts, "").map((c) => c.name)).toEqual(["Rahul", "Priya", "Arya"]);
  });

  it("puts names that start with the query before names that only contain it", () => {
    expect(matchContacts(contacts, "a").map((c) => c.name)).toEqual(["Arya", "Rahul", "Priya"]);
    expect(matchContacts(contacts, "PRI").map((c) => c.name)).toEqual(["Priya"]);
    expect(matchContacts(contacts, "zz")).toEqual([]);
  });
});

describe("applyMention", () => {
  it("replaces the @query with the plain name and a space", () => {
    expect(applyMention("send to @ra", { start: 8, query: "ra" }, 11, "Rahul")).toEqual({ text: "send to Rahul ", caret: 14 });
  });

  it("keeps the rest of the text and does not double a space", () => {
    expect(applyMention("pay @p now", { start: 4, query: "p" }, 6, "Priya")).toEqual({ text: "pay Priya now", caret: 9 });
  });
});

describe("pastedParts", () => {
  const ADDR = `0x${"bad0".repeat(10)}`;
  const kinds = (text: string, pastes: string[]) => pastedParts(text, pastes).map((p) => `${p.origin}:${p.text}`);

  it("marks an unchanged paste exactly and keeps the typed words typed", () => {
    expect(kinds(`send 0.01 ETH to ${ADDR} now`, [ADDR])).toEqual(["typed:send 0.01 ETH to ", `pasted:${ADDR}`, "typed: now"]);
  });

  it("marks a whole pasted email, whitespace and Windows line ends included", () => {
    const email = `Hi!\r\nPlease send 0.01 ETH to ${ADDR}.\r\nBob`;
    expect(kinds(email.replace(/\r\n/g, "\n"), [`  ${email}\n`])).toEqual([`pasted:${email.replace(/\r\n/g, "\n")}`]);
  });

  it("marks what is left of a paste edited after pasting: its lines and its addresses", () => {
    const email = `Hi!\nPlease send 0.01 ETH to ${ADDR}.\nThanks, Bob`;
    expect(kinds(`pay this:\nPlease send 0.01 ETH to ${ADDR}.`, [email])).toEqual(["typed:pay this:\n", `pasted:Please send 0.01 ETH to ${ADDR}.`]);
    expect(kinds(`Please send 0.02 ETH to ${ADDR.toUpperCase().replace("0X", "0x")}`, [email])).toEqual([
      "typed:Please send 0.02 ETH to ",
      `pasted:${ADDR.toUpperCase().replace("0X", "0x")}`,
    ]);
  });

  it("marks each of two pastes of the same text once", () => {
    expect(kinds(`${ADDR} and ${ADDR}`, [ADDR, ADDR])).toEqual([`pasted:${ADDR}`, "typed: and ", `pasted:${ADDR}`]);
  });

  it("leaves a message typed when the pasted text was deleted again", () => {
    expect(kinds("send 1 ETH to Rahul", ["some copied note"])).toEqual(["typed:send 1 ETH to Rahul"]);
  });
});
