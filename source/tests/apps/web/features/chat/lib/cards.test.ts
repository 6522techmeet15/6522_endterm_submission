import { describe, expect, it } from "vitest";
import { CARD_GONE, cardLine, cardStatus } from "@/features/chat/lib/cards";
import type { CardEntry } from "@/features/sessions/lib/entries";

const entry: CardEntry = { id: "k1", turnId: "t1", at: 1, kind: "card", card: "transfer", ref: "p1", text: "checked a transfer of 0.01 ETH to Chetan." };
const gone = { controller: { getReview: () => { throw new Error("not found"); } }, limits: null, automations: null } as never;

describe("cardLine", () => {
  it("is the card's text and its status line; a waiting card says why it is not paid automatically", () => {
    expect(cardLine({ ...entry, note: "More than the permission allows in one period." }, { kind: "waiting", expiresAt: 5 })).toBe(
      "checked a transfer of 0.01 ETH to Chetan. Waiting for your approval (not paid automatically: More than the permission allows in one period.).",
    );
    expect(cardLine(entry, { kind: "final", line: "Confirmed." })).toBe("checked a transfer of 0.01 ETH to Chetan. Confirmed.");
    expect(cardLine(entry, null)).toBe(entry.text);
  });

  it("a ticket inside the spend limit says MetaMask was not needed, not that it was done in the wallet", () => {
    const wallet: CardEntry = { ...entry, card: "wallet", ref: "wr_1", text: "prepared a wallet request: Pay Tanmay 0.001 ETH every day." };
    const core = (method: string, state: string) =>
      ({ controller: {}, limits: null, automations: { requests: () => [{ requestId: "wr_1", state, request: { method } }] } }) as never;
    expect(cardStatus(wallet, core("app_key_ticket", "done"))).toEqual({ kind: "final", line: "Approved. MetaMask was not needed." });
    expect(cardStatus(wallet, core("app_key_ticket", "in_wallet"))).toEqual({ kind: "running", line: "Signing inside your spend limit." });
    expect(cardStatus(wallet, core("wallet_requestExecutionPermissions", "done"))).toEqual({ kind: "final", line: "Done in your wallet." });
  });

  it("a card whose record is gone uses its saved outcome", () => {
    const outcome = "Expired before it was approved. Nothing was sent.";
    expect(cardLine({ ...entry, outcome }, cardStatus({ ...entry, outcome }, gone))).toBe(`${entry.text} ${outcome}`);
    expect(cardLine(entry, cardStatus(entry, gone))).toBe(`${entry.text} ${CARD_GONE}`);
  });
});
