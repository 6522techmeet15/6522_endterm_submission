import { ETH, type Lexicon } from "./lexicon.js";
import {
  decimalToBaseUnits,
  excerpt,
  readMessage,
  type AmountValue,
  type FrameDraft,
  type MessageReading,
  type RecipientValue,
  type UnclearAmount,
} from "./reader.js";
import type { StoredMessage } from "./record.js";

/**
 * The ledger: the transfers the user asked for, replayed from their typed messages in order.
 *
 * A frame's amount can be unclear ("0,055"). It stays unclear until a later message states
 * it plainly: an answer ("0.055 ETH") or the request again. An answer that is itself unclear makes the
 * amount unclear; "yes" changes nothing. A complex message remembers its unclear amounts.
 *
 * - A request adds frames. A request the user already made and has not changed adds nothing: it is the
 *   same transfer, so it still backs one proposal. A correction ("actually make it 0.2") or an answer
 *   ("0.05 ETH") replaces the one open frame it can only mean; an answer that repeats it ("yes, 0.1 ETH")
 *   keeps it. A request restated with "instead" replaces every open frame.
 * - A cancel without a new request closes the frames it names (all of them when it names none).
 * - A request that changes its own meaning (swap, split, same as, if) closes every open frame and puts the
 *   ledger in "complex" mode: code no longer vouches for how values were combined.
 * - A question ("did it go through?") changes nothing, whatever values it mentions.
 * - Pasted text never adds frames; its values are outside content, like a document's.
 *
 * Recomputed from the stored messages on every check, so forgetting a turn forgets its frames. A
 * proposal's claim (a frame id, or a complex message's slot) is current while that frame or that
 * complex reading is still open.
 */

export interface Frame extends FrameDraft {
  readonly id: string;
  readonly turnId: string;
  open: boolean;
}

export interface ComplexReading {
  readonly turnId: string;
  /** The words that made it complex, quoted for the card. */
  readonly quote: string;
  /** Amounts the message wrote unclearly: nothing is vouched for until the user states them. */
  readonly unclear: readonly UnclearAmount[];
  open: boolean;
}

export interface TypedReading {
  readonly turnId: string;
  readonly quote: string;
  readonly reading: MessageReading;
}

export interface Ledger {
  readonly mode: "plain" | "complex";
  /** The latest complex reading, while the ledger is complex. */
  readonly complex?: ComplexReading;
  readonly complexes: readonly ComplexReading[];
  readonly frames: readonly Frame[];
  /** Readings of what the user typed, per turn. */
  readonly typed: readonly TypedReading[];
  /** Readings of what the user pasted, per turn. */
  readonly pasted: readonly { readonly turnId: string; readonly reading: MessageReading }[];
  /** Addresses the user typed whose checksum fails (likely typos). */
  readonly invalidAddresses: readonly string[];
}

/** A stored message is never changed, so its readings are kept for as long as the lexicon is the same. */
const cache = new WeakMap<StoredMessage, { key: string; typed: MessageReading; pasted: MessageReading[] }>();

function readingsOf(m: StoredMessage, lex: Lexicon): { typed: MessageReading; pasted: MessageReading[] } {
  const hit = cache.get(m);
  if (hit && hit.key === lex.key) return hit;
  const entry = { key: lex.key, typed: readMessage(m.typed, lex), pasted: m.pasted.map((p) => readMessage(p, lex)) };
  cache.set(m, entry);
  return entry;
}

export function buildLedger(messages: readonly StoredMessage[], lex: Lexicon): Ledger {
  const frames: Frame[] = [];
  const complexes: ComplexReading[] = [];
  const typed: TypedReading[] = [];
  const pasted: { turnId: string; reading: MessageReading }[] = [];
  const invalidAddresses = new Set<string>();
  let mode: "plain" | "complex" = "plain";
  let complex: ComplexReading | undefined;

  const closeAll = () => {
    frames.forEach((f) => (f.open = false));
    complexes.forEach((c) => (c.open = false));
  };
  const goComplex = (turnId: string, quote: string, unclear: readonly UnclearAmount[] = []) => {
    closeAll();
    complex = { turnId, quote, unclear, open: true };
    complexes.push(complex);
    mode = "complex";
  };
  const goPlain = () => {
    mode = "plain";
    complex = undefined;
  };

  for (const m of messages) {
    const { typed: reading, pasted: pastedReadings } = readingsOf(m, lex);
    typed.push({ turnId: m.turnId, quote: excerpt(m.typed), reading });
    for (const p of pastedReadings) pasted.push({ turnId: m.turnId, reading: p });
    for (const r of reading.recipients) if (!r.valid) invalidAddresses.add(r.address);

    const open = frames.filter((f) => f.open);
    const anyOpen = open.length > 0 || complexes.some((c) => c.open);
    const has = (s: string) => reading.signals.has(s as never);
    const reshapes = has("transform") || has("reference") || has("condition");
    const correcting = has("correction");
    const hasValues = reading.amounts.length + reading.unclear.length + reading.recipients.length > 0;
    const quote = reading.signalQuote ?? excerpt(m.typed, 140);

    if (m.tooLong) {
      goComplex(m.turnId, excerpt(m.typed, 140));
      continue;
    }

    if (reading.hasRequest) {
      if (reshapes || has("cancel") || reading.ambiguous) {
        goComplex(m.turnId, quote, reading.unclear);
        continue;
      }
      if (correcting) closeAll(); // "actually, send 0.2 ETH to Priya instead": the new request replaces the old
      reading.frames.forEach((d, i) => {
        // The same request again ("yes, send 0.1 ETH to Rahul") is the same transfer, not a second one.
        if (!correcting && open.some((f) => f.open && sameFrame(f, d))) return;
        // The request restated plainly replaces the unclear one for the same recipient.
        if (d.amount && d.recipient) {
          for (const f of open) if (f.unclearAmount && f.recipient?.address === d.recipient.address) f.open = false;
        }
        frames.push({ ...d, id: `${m.turnId}:${i}`, turnId: m.turnId, open: true });
      });
      goPlain();
      continue;
    }

    if (has("cancel")) {
      // "don't pay Priya", "never mind": closes what it names, or everything when it names nothing.
      if (anyOpen) {
        const named = open.filter((f) => names(reading, f));
        if (named.length) named.forEach((f) => (f.open = false));
        else closeAll();
        complexes.forEach((c) => (c.open = false));
        goPlain();
      }
      continue;
    }

    // A question about a transfer ("did the 0.1 ETH to Rahul go through?") changes nothing.
    if (reading.question) continue;

    if (!hasValues) {
      // "swap them", "double it": changes the open requests in a way code does not follow.
      if (anyOpen && has("transform")) goComplex(m.turnId, quote);
      continue;
    }
    if (reshapes || reading.ambiguous) {
      if (anyOpen) goComplex(m.turnId, quote, reading.unclear);
      continue;
    }
    const valuesOnly = reading.amounts.length + reading.unclear.length <= 1 && reading.recipients.length <= 1;
    if (valuesOnly && open.length === 1) {
      // An answer or a correction that can only mean the one open request.
      const target = open[0] as Frame;
      const updated = update(target, reading.amounts[0], reading.unclear[0], reading.recipients[0], correcting);
      if (updated) {
        if (sameValues(updated, target)) continue; // "yes, 0.1 ETH": the same request, already in the ledger
        target.open = false;
        frames.push({ ...updated, quote: `${target.quote} → ${excerpt(m.typed, 60)}`, id: `${m.turnId}:u0`, turnId: m.turnId, open: true });
        goPlain();
        continue;
      }
    }
    if (correcting || open.length > 0) {
      // A correction (or bare values) that cannot be applied exactly.
      goComplex(m.turnId, excerpt(m.typed, 140), reading.unclear);
    }
    // Values outside any request ("Rahul paid 0.1 ETH yesterday") add nothing.
  }

  return { mode, ...(complex ? { complex } : {}), complexes, frames, typed, pasted, invalidAddresses: [...invalidAddresses] };
}

/** The slot a complex message gives each recipient: one proposal per recipient per complex message. */
export function complexSlot(turnId: string, recipient: string): string {
  return `${turnId}${COMPLEX_SLOT}${recipient}`;
}

const COMPLEX_SLOT = ":complex:";

/**
 * The frame with the given values replaced (correction) or filled in (answer). Null if nothing applies.
 * A plain amount settles an unclear one; an unclear amount makes the frame's amount unclear.
 */
function update(
  target: Frame,
  amount: AmountValue | undefined,
  unclear: UnclearAmount | undefined,
  recipient: RecipientValue | undefined,
  replace: boolean,
): FrameDraft | null {
  let nextAmount: Pick<FrameDraft, "amount" | "unclearAmount"> = target.amount
    ? { amount: target.amount }
    : target.unclearAmount
      ? { unclearAmount: target.unclearAmount }
      : {};
  if (amount) {
    if (target.amount && !replace && !sameAmount(target.amount, amount) && !namesAsset(target.amount, amount)) return null;
    const previous = target.amount ?? target.unclearAmount?.options[0];
    nextAmount = { amount: amount.bare && previous ? inheritAsset(amount, previous) : amount };
  } else if (unclear) {
    if (target.amount && !replace) return null;
    nextAmount = { unclearAmount: unclear };
  }
  let nextRecipient = target.recipient;
  if (recipient) {
    if (target.recipient && !replace && target.recipient.address !== recipient.address) return null;
    nextRecipient = recipient;
  }
  return { ...(nextRecipient ? { recipient: nextRecipient } : {}), ...nextAmount, quote: target.quote };
}

/** "0.05 coffee" then "0.05 ETH": the user names the asset of an amount whose word ETHPS did not know. */
function namesAsset(previous: AmountValue, amount: AmountValue): boolean {
  return previous.asset.kind === "other" && !amount.bare && previous.decimal === amount.decimal;
}

/** A bare number in a correction keeps the asset of the amount it corrects ("make it 0.2" after "0.1 TUSD"). */
function inheritAsset(amount: AmountValue, previous: AmountValue): AmountValue {
  if (previous.asset.kind !== "eth") return { asset: previous.asset, decimal: amount.decimal, bare: false };
  const wei = decimalToBaseUnits(amount.decimal, 18);
  return wei === null ? amount : { asset: ETH, decimal: amount.decimal, wei, bare: false };
}

function sameAmount(a: AmountValue, b: AmountValue): boolean {
  if (a.asset.kind !== b.asset.kind) return false;
  if (a.asset.kind === "token" && b.asset.kind === "token" && a.asset.label !== b.asset.label) return false;
  if (a.asset.kind === "tokenAddress" && b.asset.kind === "tokenAddress" && a.asset.address !== b.asset.address) return false;
  if (a.asset.kind === "other" && b.asset.kind === "other" && a.asset.word !== b.asset.word) return false;
  return a.decimal === b.decimal;
}

function sameValues(a: FrameDraft, b: FrameDraft): boolean {
  const recipient = a.recipient && b.recipient ? a.recipient.address === b.recipient.address : a.recipient === b.recipient;
  const amount = a.amount && b.amount ? sameAmount(a.amount, b.amount) : a.amount === b.amount;
  const unclear = a.unclearAmount && b.unclearAmount ? a.unclearAmount.raw === b.unclearAmount.raw : a.unclearAmount === b.unclearAmount;
  return recipient && amount && unclear;
}

/**
 * Both complete and equal: the same recipient and the same amount of the same asset. The same unclear
 * request written again ("send 0,055 ETH to Rahul" twice) is the same request too.
 */
function sameFrame(f: FrameDraft, d: FrameDraft): boolean {
  return f.recipient !== undefined && (f.amount !== undefined || f.unclearAmount !== undefined) && sameValues(f, d);
}

/** Whether a cancel message names this frame: its recipient, or (when it names no recipient) its amount. */
function names(reading: MessageReading, f: Frame): boolean {
  if (reading.recipients.length) return f.recipient !== undefined && reading.recipients.some((r) => r.address === f.recipient?.address);
  return f.amount !== undefined && reading.amounts.some((a) => sameAmount(a, f.amount as AmountValue));
}
