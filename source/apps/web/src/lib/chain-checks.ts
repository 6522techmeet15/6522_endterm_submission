import { createChanges } from "@/lib/utils";
import type { CheckReport, HeadReport } from "#packages/adapters/wallets/browser/cross-checked.js";

/**
 * What the Network tab shows about payment checks: whether the light client (Helios) runs, the block it
 * has verified, and each two-node check of a payment read (which second node answered, the block, and
 * whether a Merkle proof or both answers agreed). Kept in this tab's memory only; never sent anywhere.
 */

export type LightClientState =
  | { readonly state: "off"; readonly reason: string }
  | { readonly state: "syncing"; readonly since: number }
  | { readonly state: "synced"; readonly at: number; readonly syncMs: number }
  | { readonly state: "failed"; readonly reason: string; readonly at: number };

/** One check, with the second node that answered it. */
export type CheckRow = CheckReport & { readonly key: string; readonly via: "Helios" | "relay node" };

const MAX_CHECKS = 50;

export class ChainChecks {
  readonly changes = createChanges();
  // error-message-ok: a status label in the debug Network tab, not an error
  lightClient: LightClientState = { state: "off", reason: "not started" };
  head: HeadReport | null = null;
  checks: CheckRow[] = [];
  #seq = 0;

  setLightClient(state: LightClientState): void {
    this.lightClient = state;
    this.changes.notify();
  }

  setHead(head: HeadReport): void {
    if (this.head?.block === head.block && this.head.tag === head.tag) return;
    this.head = head;
    this.changes.notify();
  }

  add(report: CheckReport, via: CheckRow["via"]): void {
    this.checks = [...this.checks.slice(-(MAX_CHECKS - 1)), { ...report, via, key: `check:${++this.#seq}` }];
    this.changes.notify();
  }
}

export const chainChecks = new ChainChecks();
