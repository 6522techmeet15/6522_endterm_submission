/**
 * Transfer proposals kept in the local chat server's general.db (ServerStorage), so a reload does not
 * lose cards that are waiting for the user or already sent. Never sent anywhere else.
 *
 * Read back as history only. Storage is not trusted: the digest is an unkeyed hash, so anything that
 * can write general.db (or the page's saved values) can write a self-consistent record. On start the controller's
 * recoverInterrupted() therefore expires every restored card still waiting for approval and stops
 * any that were approved or with the wallet; nothing restored here can be approved or sent.
 * Records hold addresses, amounts, digests and transaction hashes (all public), never keys.
 */
import type { ProposalRecord, ProposalStore } from "#packages/core/controller/index.js";
import type { KeyValueStorage } from "../../../lib/utils.js";
import { PAGE } from "../../../lib/config.js";

export const PROPOSALS_KEY = "ethps.proposals.v1";
/** Newest first; older ones are dropped (ethps.toml web.max_proposals). */
export const MAX_PROPOSALS = PAGE["web.max_proposals"];

export class SavedProposalStore implements ProposalStore {
  readonly #records = new Map<string, ProposalRecord>();
  readonly #storage: KeyValueStorage | null;

  constructor(storage: KeyValueStorage | null) {
    this.#storage = storage;
    for (const record of load(storage)) this.#records.set(record.id, record);
  }

  get(id: string): ProposalRecord | undefined {
    const r = this.#records.get(id);
    return r ? structuredClone(r) : undefined;
  }

  set(record: ProposalRecord): void {
    this.#records.set(record.id, structuredClone(record));
    this.#save();
  }

  values(): ProposalRecord[] {
    return [...this.#records.values()].map((r) => structuredClone(r));
  }

  #save(): void {
    const newest = [...this.#records.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, MAX_PROPOSALS);
    for (const id of [...this.#records.keys()]) if (!newest.some((r) => r.id === id)) this.#records.delete(id);
    try {
      this.#storage?.setItem(PROPOSALS_KEY, JSON.stringify(newest, (_k, v: unknown) => (typeof v === "bigint" ? { $bigint: v.toString() } : v)));
    } catch {
      // Storage full or blocked: proposals still work for this page, they just will not survive a reload.
    }
  }
}

function load(storage: KeyValueStorage | null): ProposalRecord[] {
  let raw: string | null = null;
  try {
    raw = storage?.getItem(PROPOSALS_KEY) ?? null;
  } catch {
    return [];
  }
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw, (_k, v: unknown) => {
      if (typeof v === "object" && v !== null && Object.keys(v).length === 1 && typeof (v as { $bigint?: unknown }).$bigint === "string") {
        const text = (v as { $bigint: string }).$bigint;
        return /^-?\d+$/.test(text) ? BigInt(text) : v;
      }
      return v;
    });
    return Array.isArray(parsed) ? parsed.filter(isRecord) : [];
  } catch {
    return [];
  }
}

/** Only the shape the controller needs; anything else in storage is ignored, not trusted. */
function isRecord(value: unknown): value is ProposalRecord {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  const tx = r.transaction as Record<string, unknown> | undefined;
  return (
    typeof r.id === "string" &&
    typeof r.state === "string" &&
    typeof r.digest === "string" &&
    typeof r.createdAt === "number" &&
    typeof r.expiresAt === "number" &&
    typeof r.intent === "object" && r.intent !== null &&
    typeof tx === "object" && tx !== null && typeof tx.value === "bigint" &&
    Array.isArray(r.checks) && Array.isArray(r.history) && Array.isArray(r.provenance) && Array.isArray(r.confirmations)
  );
}
