import type { ProposalState, TransferReview } from "#packages/core/controller/index.js";
import { RECORDS } from "../../../lib/config.js";
import { amountText, assetUnit, reviewTitle, STATE_TONES } from "../../transfers/lib/transfer-review.js";

/**
 * One row per proposal in the chat server's database, from the controller's own record. For the user
 * to read only: nothing reads it back into a decision, and it is never sent to the model.
 */
export interface ActivityEntry {
  readonly id: string;
  readonly chain_id: number;
  readonly kind: TransferReview["kind"];
  readonly state: ProposalState;
  readonly title: string;
  readonly amount: string;
  readonly asset: string;
  readonly recipient: string;
  readonly recipient_name: string;
  readonly tx_hash: string;
  readonly reason: string;
  readonly created_at: string;
  /** The account that paid: one page can be used with several wallets and accounts. Empty in older rows. */
  readonly account: string;
}

export interface ActivityRemote {
  list(network: string, limit?: number): Promise<unknown[]>;
  save(network: string, entry: ActivityEntry): Promise<void>;
  /** Deletes this network's activity; resolves to how many rows went. */
  clear(network: string): Promise<number>;
}

/** One entry per transaction kind; the compiler makes it name every kind the controller has. */
const KINDS: Readonly<Record<ActivityEntry["kind"], true>> = {
  native_transfer: true,
  erc20_transfer: true,
  uniswap_swap: true,
  erc20_approve: true,
  erc20_revoke: true,
};
const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));
// The chat server refuses rows whose kind or state records.json does not list, so the file must list
// exactly the controller's. A mismatch stops the page at load instead of losing activity rows later.
if (!sameSet(RECORDS.activity.kinds, Object.keys(KINDS)) || !sameSet(RECORDS.activity.states, Object.keys(STATE_TONES))) {
  // error-message-ok: developer-only; records.json is out of step with the controller
  throw new Error("packages/contracts/records/records.json must list exactly the controller's transaction kinds and proposal states. Add or remove the ones that changed, then reload.");
}

const MAX = RECORDS.activity.maxText;
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
// Control characters are refused by the server; they never belong in these fields anyway.
// eslint-disable-next-line no-control-regex -- removing control characters is the point
const CONTROL = /[\u0000-\u001f\u007f]/g;
const clean = (text: string, max: number) => clip(text.replace(CONTROL, " ").trim(), max);
export const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** Why a proposal did not go through, in the user's words: the first failed check, else the error. */
function reasonOf(review: TransferReview): string {
  if (review.state === "rejected_by_checks") return review.checks.find((c) => c.status === "fail")?.message ?? "";
  return review.error?.message ?? "";
}

/** The row for one proposal, from the controller's record only (never from model text). */
export function activityEntry(review: TransferReview): ActivityEntry {
  return {
    id: review.proposalId,
    chain_id: review.chainId,
    kind: review.kind,
    state: review.state,
    title: clean(reviewTitle(review), MAX.title),
    amount: clean(
      review.swap
        ? review.swap.mode === "exact_input" ? review.swap.amountIn : review.swap.maxAmountIn
        : review.approval
          ? review.approval.amount
          : review.revoke
            ? review.revoke.allowance
            : amountText(review),
      MAX.amount,
    ),
    asset: clean(review.swap || review.approval ? "" : assetUnit(review), MAX.asset),
    recipient: ADDRESS.test(review.recipient) ? review.recipient : "",
    recipient_name: clean(review.recipientName ?? "", MAX.recipient_name),
    tx_hash: review.txHash && TX_HASH.test(review.txHash) ? review.txHash : "",
    reason: clean(reasonOf(review), MAX.reason),
    created_at: review.createdAt,
    account: ADDRESS.test(review.sender) ? review.sender : "",
  };
}

/** The chat server's /activity endpoint, with the same token as /chat. */
export function httpActivityRemote(url: string, token: string, fetchImpl: typeof fetch = fetch): ActivityRemote {
  const at = (network: string, extra = "") => `${url}?network=${encodeURIComponent(network)}${extra}`;
  const headers = { "X-Chat-Token": token };
  return {
    async list(network, limit = 100) {
      const response = await fetchImpl(at(network, `&limit=${limit}`), { headers });
      // error-message-ok: caught by the recorder and Settings; never shown
      if (!response.ok) throw new Error(`activity database answered ${response.status}`);
      const body = (await response.json()) as { activity?: unknown };
      return Array.isArray(body.activity) ? body.activity : [];
    },
    async save(network, entry) {
      const response = await fetchImpl(at(network), {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ activity: entry }),
      });
      // error-message-ok: caught by the recorder and Settings; never shown
      if (!response.ok) throw new Error(`activity database answered ${response.status}`);
    },
    async clear(network) {
      const response = await fetchImpl(`${url}/clear?network=${encodeURIComponent(network)}`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: "{}",
      });
      // error-message-ok: caught by the recorder and Settings; never shown
      if (!response.ok) throw new Error(`activity database answered ${response.status}`);
      const body = (await response.json()) as { cleared?: unknown };
      return typeof body.cleared === "number" ? body.cleared : 0;
    },
  };
}

/** Sends rows one at a time, newest version only, so a late "sent" never lands after "confirmed". */
export function createActivityRecorder(remote: ActivityRemote | null, networkKey: string) {
  const sent = new Map<string, string>();
  const latest = new Map<string, ActivityEntry>();
  let queue: Promise<void> = Promise.resolve();

  async function sendLatest(id: string): Promise<void> {
    const entry = latest.get(id);
    if (!remote || !entry) return;
    const key = JSON.stringify(entry);
    if (sent.get(id) === key) return;
    try {
      await remote.save(networkKey, entry);
      sent.set(id, key);
    } catch {
      // stays in `latest` and is sent by the next change or flush()
    }
  }
  const enqueue = (ids: readonly string[]): Promise<void> => {
    queue = queue.then(async () => {
      for (const id of ids) await sendLatest(id);
    });
    return queue;
  };

  return {
    /** Records a proposal's current state; does nothing if its row has not changed. */
    record(review: TransferReview): Promise<void> {
      if (!remote) return Promise.resolve();
      const entry = activityEntry(review);
      if (sent.get(entry.id) === JSON.stringify(entry)) return queue;
      latest.set(entry.id, entry);
      return enqueue([entry.id]);
    },
    /** After the user cleared activity, so nothing cleared comes back. */
    forget(): void {
      sent.clear();
      latest.clear();
    },
    /** Retries rows the server did not take. */
    flush(): Promise<void> {
      return enqueue([...latest.keys()]);
    },
    unsentCount: (): number => [...latest.values()].filter((e) => sent.get(e.id) !== JSON.stringify(e)).length,
  };
}

const STATES = new Set<string>(Object.keys(STATE_TONES));

/** A row as read back from the database: only known states, text fields as strings. */
function readEntry(raw: unknown): ActivityEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const text = (k: string) => (typeof r[k] === "string" ? (r[k] as string) : "");
  if (!text("id") || !STATES.has(text("state")) || !text("title")) return null;
  return {
    id: text("id"),
    chain_id: typeof r.chain_id === "number" ? r.chain_id : 0,
    kind: text("kind") as ActivityEntry["kind"],
    state: text("state") as ProposalState,
    title: text("title"),
    amount: text("amount"),
    asset: text("asset"),
    recipient: text("recipient"),
    recipient_name: text("recipient_name"),
    tx_hash: text("tx_hash"),
    reason: text("reason"),
    created_at: text("created_at"),
    account: ADDRESS.test(text("account")) ? text("account") : "",
  };
}

export function readEntries(raw: readonly unknown[]): ActivityEntry[] {
  return raw.map(readEntry).filter((e): e is ActivityEntry => e !== null);
}

/** The database's rows, or this page's own proposals with a note when it cannot be reached. */
export async function loadActivity(
  remote: ActivityRemote | null,
  recorder: Pick<ReturnType<typeof createActivityRecorder>, "flush">,
  liveReviews: readonly TransferReview[],
  networkKey: string,
): Promise<{ entries: ActivityEntry[]; note: string }> {
  if (remote) {
    try {
      await recorder.flush();
      const live = new Set(liveReviews.map((r) => r.proposalId));
      const entries = readEntries(await remote.list(networkKey, 100));
      return { entries: entries.map((e) => (e.state === "awaiting_user_approval" && !live.has(e.id) ? { ...e, state: "expired" as const } : e)), note: "" };
    } catch {
      // shown with the note below
    }
  }
  return {
    entries: liveReviews.map(activityEntry),
    note: remote
      ? "The activity database is not reachable, so only this page's transactions are shown. Start the chat server to see all of them."
      : "Kept for this page only (no chat token set).",
  };
}
