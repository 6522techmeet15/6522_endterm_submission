import { useEffect, useState, type ReactNode } from "react";
import type { TransferReview } from "#packages/core/controller/index.js";
import type { CheckResult } from "#packages/core/validation/index.js";
import type { IntentField } from "#packages/core/intent/index.js";
import { Address } from "@/components/ui/address";
import { Aura } from "@/components/ui/aura";
import { Badge } from "@/components/ui/badge";
import { Button, buttonClass } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { SafeDisclosure } from "@/components/ui/disclosure";
import { Icon } from "@/components/ui/icon";
import { KeyValues, type KeyValue } from "@/components/ui/key-values";
import { Orb } from "@/components/ui/orb";
import { Stepper } from "@/components/ui/stepper";
import type { CardContext } from "@/features/transfers/lib/approvals";
import {
  allConfirmed,
  amountPhrase,
  amountText,
  approvalUnit,
  assetUnit,
  isWaiting,
  pairedReading,
  reviewKind,
  reviewSummary,
  sideUnit,
  SOURCE_CHECKS,
  spenderText,
  STATE_TONES,
  stateLabel,
  transferSteps,
  transferVerdict,
  type SwapSide,
} from "@/features/transfers/lib/transfer-review";
import { shortAddress, timeAgo } from "@/lib/format";
import { cx } from "@/lib/utils";
import { useApprovals } from "@/providers/services-provider";
import { useWalletName } from "@/features/wallet/hooks/use-wallet-info";

const Muted = ({ children }: { children: ReactNode }) => <span className="text-ink-3">{children}</span>;

/** Rows that are on the card itself; every other row waits under Details. The network is always on the card: the page can switch networks, and on Ethereum it is real money. */
const FACT_LABELS = new Set(["You asked", "Network fee", "Fee advice"]);
const DETAIL_LABELS = new Set(["Token"]);
const AURAS = { neutral: "safe", accent: "safe", positive: "safe", caution: "caution", negative: "stop" } as const;

/**
 * What the user reads before approving: every value from the controller's review, never model text. The
 * amount and the recipient lead, then the verdict; the checks and the technical values are one click away,
 * never gone.
 */
export function TransferCard({ review, ctx, embedded, framed = true }: { review: TransferReview; ctx: CardContext; embedded?: boolean; framed?: boolean }) {
  const verdict = transferVerdict(review, ctx.confirmed);
  const kind = reviewKind(review);
  const waiting = isWaiting(review);
  const rows = summaryRows(review, ctx);
  const facts = rows.filter((r) => FACT_LABELS.has(r.label));
  const own = rows.filter((r) => !FACT_LABELS.has(r.label) && !(DETAIL_LABELS.has(r.label) && !review.swap && !review.approval && !review.revoke));
  const details = [...rows.filter((r) => DETAIL_LABELS.has(r.label) && !own.includes(r)), ...technicalRows(review, ctx)];
  const safe = verdict.tone === "positive" && !verdict.body;
  return (
    <article
      className={cx("transfer grid min-w-0 gap-5", framed && !embedded && "rounded-[24px] bg-sheet p-5 shadow-float")}
      {...(embedded ? {} : { id: `transfer-${review.proposalId}`, tabIndex: -1 })}
      aria-label={`${kind}: ${reviewSummary(review)}`}
    >
      {!embedded && (
        <>
          {/* The kind and state stay readable for screen readers and the test harness; the state shows once it is not "waiting". */}
          <header className={cx("transfer-head flex items-center justify-between gap-2", waiting && "sr-only")}>
            <p className="transfer-kind text-[13.5px] text-ink-3">{kind}</p>
            <Badge tone={STATE_TONES[review.state]}>{stateLabel(review.state)}</Badge>
          </header>
          <What review={review} tone={AURAS[verdict.tone]} />
        </>
      )}
      {safe ? (
        <SafeDisclosure title={verdict.title}>
          <Checks checks={review.checks} />
          <KeyValues rows={details} />
        </SafeDisclosure>
      ) : (
        <Callout tone={verdict.tone} title={verdict.title} {...(verdict.body ? { body: verdict.body } : {})} items={verdict.items} alert={verdict.tone === "negative" || verdict.tone === "caution"} />
      )}
      {!embedded && facts.length > 0 && <KeyValues rows={facts} />}
      {own.length > 0 && <KeyValues rows={own} />}
      {!waiting && <Stepper steps={transferSteps(review)} label="Transfer progress" />}
      <Pending review={review} ctx={ctx} />
      <UntrustedToken review={review} ctx={ctx} />
      {review.revoke && waiting && (
        <Callout
          tone="caution"
          title="Revoking an approval"
          items={[
            "This sets the spender's allowance to 0. It cannot give anyone more access, and it costs a network fee.",
            'Your wallet may show an editable "spending cap" (MetaMask does). Leave it at 0: any other value would grant an approval, and ETHPS will flag the transaction as different from what you approved.',
            "It does not undo what the spender already took. A spender watching the network could still use the allowance before the revoke is mined.",
          ]}
        />
      )}
      <Ticks review={review} ctx={ctx} />
      {review.untrustedAgentNote && <p className="text-[13.5px] text-ink-3 [overflow-wrap:anywhere]">Note from the assistant, not checked by ETHPS: {review.untrustedAgentNote}</p>}
      {!safe && (
        <details className="group">
          <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 text-[14px] text-ink-2 hover:text-ink [&::-webkit-details-marker]:hidden">
            {foldedChecksLabel("Details", review.checks)}
            <Icon name="caretDown" className="size-4 transition-transform group-open:rotate-180" />
          </summary>
          <div className="mt-3 grid gap-4">
            <Checks checks={review.checks} />
            <KeyValues rows={details} />
          </div>
        </details>
      )}
      <Actions review={review} ctx={ctx} />
    </article>
  );
}

/** The headline: what moves and to whom. A swap pays out to the user's own account. */
function What({ review, tone }: { review: TransferReview; tone: "safe" | "caution" | "stop" }) {
  const amount = (value: string, unit: string, sub?: string) => (
    <div className="relative isolate grid justify-items-center gap-1 pt-2 pb-1.5 text-center">
      <Aura tone={tone} className="-inset-x-10 -inset-y-6" />
      <p className="font-display text-[clamp(40px,8vw,58px)]/none font-semibold tracking-[-0.02em] [overflow-wrap:anywhere] [font-variation-settings:'opsz'_96]">
        {value}
        <span className="ml-1.5 text-[0.42em] font-medium tracking-normal text-ink-2">{unit}</span>
      </p>
      {sub && <p className="text-[16px] text-ink-2">{sub}</p>}
    </div>
  );
  const party = (address: string, name: string, known?: string | null, tag?: ReactNode) => (
    <div className="grid gap-2.5">
      <div className="flex min-w-0 items-center gap-3">
        <Orb address={address} name={known} />
        <div className="min-w-0">
          <p className="transfer-to-name text-[16px]/5 font-semibold">{name}</p>
          {tag}
        </div>
      </div>
      <Address address={address} className="transfer-to-addr" />
    </div>
  );
  const { swap, revoke, approval } = review;
  const newTag = review.firstTimeRecipient && isWaiting(review) ? <p className="text-[13.5px] text-amber">First payment to this address</p> : null;
  return (
    <div className="grid gap-5">
      {swap ? (
        <>
          {amount(swap.mode === "exact_input" ? swap.amountIn : `≤ ${swap.maxAmountIn}`, sideUnit(swap.tokenIn), `${swap.mode === "exact_input" ? `for at least ${swap.minAmountOut}` : `for exactly ${swap.amountOut}`} ${sideUnit(swap.tokenOut)}`)}
          {party(swap.recipient, "Paid out to your account")}
        </>
      ) : revoke ? (
        <>
          {amount(revoke.unlimited ? "Unlimited" : revoke.allowance, assetUnit(review))}
          {party(review.recipient, review.recipientName ? `${review.recipientName} loses this permission` : "This spender loses this permission", review.recipientName)}
        </>
      ) : approval ? (
        <>
          {amount(approval.amount, approvalUnit(approval))}
          {party(approval.spender, "Uniswap's router may take this, for one swap")}
        </>
      ) : (
        <>
          {amount(amountText(review), assetUnit(review), review.conversion ? `$${review.conversion.usd} at 1 ETH = $${review.conversion.rate}` : undefined)}
          {party(review.recipient, review.recipientName ? `To ${review.recipientName}` : "To this address", review.recipientName, newTag)}
        </>
      )}
    </div>
  );
}

/** Why a sent transfer has no receipt, in words the user can act on. */
function Pending({ review, ctx }: { review: TransferReview; ctx: CardContext }) {
  const d = ctx.pending;
  if (!d || review.state !== "submitted") return null;
  if (d.kind === "unknown") {
    return <Callout tone="caution" alert title="The network does not know this transaction" body="It may have been dropped, or not reached the network yet. Check your wallet's activity before trying again." />;
  }
  if (d.kind === "waiting") return <Callout tone="neutral" title="Still waiting for the network" body="This is taking longer than usual. Check your wallet's activity if it stays like this." />;
  if (d.kind !== "nonce_gap") return null;
  const body = `Your wallet sent this as transaction number ${d.txNonce}, but your account is at number ${d.accountNonce} on this network. The network holds it back until the transactions before it exist.`;
  // A real network is never reset: Cancel in MetaMask replaces this one so it can never go through.
  const earlier = Number(d.txNonce) - 1 > Number(d.accountNonce) ? `transactions ${d.accountNonce} to ${Number(d.txNonce) - 1}` : `transaction ${d.accountNonce}`;
  const items = ctx.localChain
    ? [
        "This usually happens when your wallet remembers transactions from an earlier test chain.",
        "Fix it in your wallet by resetting this account's activity (in MetaMask: Settings, Advanced, Clear activity tab data).",
        `If you make the transfer again, this one can still go through later, once your account reaches number ${d.txNonce}. On a local test chain, restarting the chain drops it.`,
      ]
    : [
        "To stop this payment: in your wallet's activity, choose Cancel on it. Your wallet replaces it with an empty transaction of the same number, so the payment can never go through. Cancelling costs a small network fee.",
        `To let it through: ${earlier} must reach the network first. If your wallet shows it as pending, choose Speed up (or Cancel) there.`,
        "Do not simply make the transfer again: this one can still go through later, and you would pay twice.",
      ];
  return <Callout tone="caution" alert title="Stuck: waiting for earlier transactions" body={body} items={items} />;
}

/** A token not on the trusted list: the user must confirm it, and the access layer enforces that. */
function UntrustedToken({ review, ctx }: { review: TransferReview; ctx: CardContext }) {
  const approvals = useApprovals();
  const token = review.token;
  if (!token || token.trusted) return null;
  const items = [
    `Contract ${token.address} is not on this app's trusted token list.`,
    ...(token.untrustedSymbol ? [`It calls itself "${token.untrustedSymbol}", but anyone can deploy a token with that name.`] : []),
    review.revoke
      ? "Revoking calls this contract's own code. Check the contract address; a revoke cannot give anyone more access."
      : `The amount uses the ${token.decimals} decimals the contract reports: ${token.amountRaw} raw units will be sent.`,
  ];
  return (
    <Callout
      tone="caution"
      title={review.needsTokenAcknowledgement ? "Untrusted token: confirm it before you approve" : "Untrusted token, confirmed by you"}
      items={items}
      actions={
        review.needsTokenAcknowledgement && (
          <Button
            label="I checked the contract, use this token"
            variant="caution"
            size="sm"
            disabled={ctx.locked || ctx.turnInProgress}
            data-action="acknowledge"
            data-id={review.proposalId}
            data-digest={review.digest}
            onClick={() => approvals.acknowledge(review.proposalId, review.digest)}
          />
        )
      }
    />
  );
}

/** One of the user's own ticks: amber until ticked, then green. Used on a payment's card and once per value on a group card. */
export function TickBox({ checked, disabled, text, onChange, data }: { checked: boolean; disabled?: boolean; text: ReactNode; onChange: (checked: boolean) => void; data: Record<`data-${string}`, string> }) {
  return (
    <label className={cx("relative flex cursor-pointer items-center gap-3 rounded-2xl px-3.5 py-3 transition-colors", checked ? "bg-jade-soft" : "bg-amber-soft", disabled && "cursor-not-allowed opacity-60")}>
      <input type="checkbox" {...data} checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} className="peer sr-only" />
      <span className={cx("grid size-6 shrink-0 place-items-center rounded-full border-2 transition-colors peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-jade", checked ? "border-jade bg-jade text-white" : "border-amber text-transparent")}>
        <Icon name="check" className="size-3.5" />
      </span>
      <span>{text}</span>
    </label>
  );
}

/** The user's own ticks for values that came from a document (never ticked for them). In a group the group card asks once per value instead. */
function Ticks({ review, ctx }: { review: TransferReview; ctx: CardContext }) {
  const approvals = useApprovals();
  if (ctx.inGroup || !review.requiredConfirmations.length || !isWaiting(review)) return null;
  const box = (fields: IntentField[], text: string) => (
    <TickBox
      key={fields.join(",")}
      checked={fields.every((f) => ctx.confirmed.has(f))}
      text={text}
      data={{ "data-confirm": fields.join(","), "data-id": review.proposalId }}
      onChange={(checked) => approvals.tick(review.proposalId, fields, checked)}
    />
  );
  const paired = pairedReading(review);
  const others = paired ? review.requiredConfirmations.filter((c) => c.field !== "recipient" && c.field !== "amount") : review.requiredConfirmations;
  const what = amountPhrase(review);
  return (
    <fieldset className="grid gap-2">
      <legend className="mb-2 font-semibold">{paired ? "Check this yourself" : "Check these values yourself"}</legend>
      {paired &&
        box(
          ["recipient", "amount"],
          `I have checked that ${what} to ${review.recipientName ?? shortAddress(review.recipient)} is what my message asked for.${paired.workedOut ? ` ${what} is not in my words; the assistant worked it out${paired.formula ? ` as ${paired.formula}` : ""}.` : ""}`,
        )}
      {others.map((c) => box([c.field], c.prompt))}
    </fieldset>
  );
}

const STATUS_TEXT: Record<string, string> = { pass: "passed", warn: "check", fail: "failed", skipped: "skipped" };
const STATUS_ICONS = { pass: ["check", "text-jade"], warn: ["alert", "text-amber"], fail: ["x", "text-coral"], skipped: ["info", "text-ink-3"] } as const;

/**
 * The closed line that opens a card's safety checks. Every card folds its checks until the user opens them; the line
 * says how many did not pass, so folding never hides that one needs a look.
 */
export function foldedChecksLabel(label: string, checks: readonly CheckResult[]): string {
  const n = checks.filter((c) => !SOURCE_CHECKS.has(c.id) && (c.status === "warn" || c.status === "fail")).length;
  return n === 0 ? label : `${label} · ${n} ${n === 1 ? "check" : "checks"} to look at`;
}

export function Checks({ checks: all }: { checks: readonly CheckResult[] }) {
  const checks = all.filter((c) => !SOURCE_CHECKS.has(c.id));
  if (!checks.length) return null;
  return (
    <ul className="check-list grid gap-2" aria-label="Safety checks">
      {checks.map((c) => {
        const [icon, color] = STATUS_ICONS[c.status as keyof typeof STATUS_ICONS] ?? STATUS_ICONS.skipped;
        return (
          <li key={c.id} className="flex gap-2.5 text-[14px] text-ink-2">
            <span className={cx("check-status mt-0.5 shrink-0", `check-${c.status}`, color)}>
              <Icon name={icon} className="size-4" />
              <span className="sr-only">{STATUS_TEXT[c.status] ?? c.status}</span>
            </span>
            <span>{c.message}</span>
          </li>
        );
      })}
    </ul>
  );
}

function Explorer({ base, address }: { base: string | undefined; address: string }) {
  if (!base || !/^https?:\/\//.test(base)) return null;
  return (
    <>
      {" "}
      <a href={`${base}/address/${address}`} target="_blank" rel="noopener noreferrer">
        View on explorer
      </a>
    </>
  );
}

function SideValue({ side }: { side: SwapSide }) {
  if (side.native) return <>ETH <Badge tone="positive">Network currency</Badge></>;
  if (side.trusted) return <>{side.symbol ?? ""}{side.name ? ` · ${side.name}` : ""} <Badge tone="positive">Trusted list</Badge></>;
  return <Badge tone="negative">Not on the trusted list</Badge>;
}

const OUTPUT_EVENT = { verified: "The chain's events show at least the minimum arriving", mismatch: "The chain's events do not show the minimum arriving", unavailable: "Could not be verified" } as const;
const REVOKE_RESULT = {
  verified: "The allowance now reads 0",
  mismatch: "The allowance is NOT 0 after the transaction. List your approvals again.",
  unavailable: "The allowance could not be read afterwards. List your approvals again.",
} as const;

function summaryRows(review: TransferReview, ctx: CardContext): KeyValue[] {
  const ex = (address: string) => <Explorer base={ctx.explorerUrl} address={address} />;
  const tokenLabel = (t: { symbol?: string | null; name?: string | null; trusted: boolean }) =>
    t.trusted ? <>{t.symbol ?? ""}{t.name ? ` · ${t.name}` : ""} <Badge tone="positive">Trusted list</Badge></> : <Badge tone="negative">Not on the trusted list</Badge>;
  const rows: KeyValue[] = [];
  const { swap, approval, conversion, revoke } = review;
  if (swap) {
    const paid = sideUnit(swap.tokenIn);
    const out = sideUnit(swap.tokenOut);
    const contract = (label: string, side: SwapSide): KeyValue[] => (side.address ? [{ label, value: <>{side.address}{ex(side.address)}</>, mono: true }] : []);
    rows.push(
      ...(swap.mode === "exact_input"
        ? [
            { label: "You pay", value: <>{swap.amountIn} {paid} · <SideValue side={swap.tokenIn} /></> },
            ...contract("Token paid", swap.tokenIn),
            { label: "You buy", value: <SideValue side={swap.tokenOut} /> },
            ...contract("Token bought", swap.tokenOut),
            { label: "Quoted", value: <>{swap.quotedAmountOut} {out} <Muted>(Uniswap quote when proposed, pool fee {swap.poolFee})</Muted></> },
            { label: "Minimum you receive", value: <>{swap.minAmountOut} {out} <Muted>(slippage limit {swap.slippage}; below this the swap reverts)</Muted></> },
          ]
        : [
            { label: "You receive", value: <>Exactly {swap.amountOut} {out} · <SideValue side={swap.tokenOut} /></> },
            ...contract("Token bought", swap.tokenOut),
            { label: "You pay with", value: <SideValue side={swap.tokenIn} /> },
            ...contract("Token paid", swap.tokenIn),
            { label: "Quoted cost", value: <>{swap.quotedAmountIn} {paid} <Muted>(Uniswap quote when proposed, pool fee {swap.poolFee})</Muted></> },
            {
              label: "Most you pay",
              value: <>{swap.maxAmountIn} {paid} <Muted>(slippage limit {swap.slippage}; above this the swap reverts{swap.tokenIn.native ? "; unused ETH is refunded in the same transaction" : ""})</Muted></>,
            },
          ]),
      { label: "Paid out to", value: <>{swap.recipient} <Muted>(your account)</Muted></>, mono: true },
      { label: "Uniswap router", value: <>{swap.router}{ex(swap.router)}</>, mono: true },
      { label: "Deadline", value: new Date(swap.deadline).toLocaleString() },
      ...(swap.outputEvent ? [{ label: "Received", value: `${swap.received ? `${swap.received} ${out} · ` : ""}${OUTPUT_EVENT[swap.outputEvent]}` }] : []),
    );
  }
  if (approval) {
    const t = approval.token;
    const unit = approvalUnit(approval);
    rows.push(
      { label: "What this is", value: `Permission for Uniswap to take your ${unit} for one swap${approval.forSwapTokenOut ? ` into ${approval.forSwapTokenOut}` : ""}. Nothing is swapped yet.` },
      { label: "Token", value: tokenLabel(t) },
      { label: "Token contract", value: <>{t.address}{ex(t.address)}</>, mono: true },
      { label: "Who may take it", value: <>{approval.spender} <Muted>(Uniswap router)</Muted>{ex(approval.spender)}</>, mono: true },
      {
        label: "How much",
        value: approval.mayLeaveAllowance
          ? `At most ${approval.amount} ${unit} (${approval.amountRaw} raw units), the most this exact-output swap may cost. Not unlimited; whatever it does not use (at most the slippage margin) stays approved to the router.`
          : `Exactly ${approval.amount} ${unit} (${approval.amountRaw} raw units). Not unlimited; the swap uses all of it.`,
      },
      { label: "Next", value: "After this is confirmed, ask the assistant to propose the swap again." },
    );
  }
  if (conversion) {
    const who = review.recipientName ?? "the recipient";
    rows.push({
      label: "Dollar amount",
      value: (
        <>
          <strong>${conversion.usd} ≈ {review.amountEth} ETH</strong>. Rate 1 ETH = ${conversion.rate} <Muted>({conversion.label}, updated {timeAgo(Date.parse(conversion.updatedAt), ctx.now)})</Muted>. {swap ? `Rounded up so you pay at least $${conversion.usd} of ETH.` : `Rounded up so ${who} gets at least $${conversion.usd}.`} Read as US dollars.{" "}
          <Muted>If the price moves too far before sending, nothing is sent and you ask again.</Muted>
        </>
      ),
    });
  }
  if (revoke) {
    const t = review.token;
    const unit = assetUnit(review);
    rows.push(
      { label: "What this is", value: `Removes ${spenderText(review)}'s permission to take your ${unit}. Nothing is sent to anyone.` },
      ...(t ? [{ label: "Token", value: tokenLabel(t) }, { label: "Token contract", value: <>{t.address}{ex(t.address)}</>, mono: true }] : []),
      {
        label: "Who loses it",
        value: <>{revoke.spender}{review.recipientName && <> <Muted>({review.recipientName})</Muted></>}{revoke.spenderType && <> <Muted>· {revoke.spenderType}</Muted></>}{ex(revoke.spender)}</>,
        mono: true,
      },
      {
        label: "Allowance removed",
        value: <>{revoke.unlimited ? "Unlimited" : <>{revoke.allowance} {unit} <Muted>({revoke.allowanceRaw} raw units)</Muted></>} <Muted>· read again just before sending</Muted></>,
      },
      ...(revoke.result ? [{ label: "Result", value: REVOKE_RESULT[revoke.result] }] : []),
    );
  } else if (review.token) {
    rows.push({ label: "Token", value: tokenLabel(review.token) });
  }
  // intent-v13: the user's own message the judge found as the request (code copies it; never the model's words).
  if (review.asked) rows.push({ label: "You asked", value: <>&ldquo;{review.asked}&rdquo;</> });
  // intent-v13: the request was only pasted text: shown as pasted, never as the user's own words.
  if (review.pastedRequest) rows.push({ label: "Pasted request", value: <>&ldquo;{review.pastedRequest}&rdquo; <Muted>· pasted, not typed by you</Muted></> });
  rows.push(
    { label: "Network", value: <>{review.networkName} <Muted>· chain {review.chainId}</Muted></> },
    { label: "Network fee", value: review.estimatedFeeEth ? `about ${review.estimatedFeeEth} ETH` : "unavailable" },
  );
  if (ctx.feeAdvice && review.state === "awaiting_user_approval") rows.push({ label: "Fee advice", value: <span className="fee-advice">{ctx.feeAdvice}</span> });
  return rows;
}

function technicalRows(review: TransferReview, ctx: CardContext): KeyValue[] {
  const ex = (address: string) => <Explorer base={ctx.explorerUrl} address={address} />;
  const token = review.token;
  return [
    { label: "From", value: review.sender, mono: true },
    ...(review.revoke
      ? [{ label: "Call", value: <>approve(spender, 0) on the token contract</> }]
      : token
        ? [
            { label: "Token contract", value: <>{token.address}{ex(token.address)}</>, mono: true },
            { label: "Exact amount", value: `${token.amountRaw} raw units, ${token.decimals} decimals${token.maxTransfer ? `; limit ${token.maxTransfer} per transfer` : ""}` },
          ]
        : [{ label: "Exact amount", value: `${review.amountWei} wei`, mono: true }]),
    ...(review.conversion
      ? [{ label: "Price feed", value: <>{review.conversion.feed}{ex(review.conversion.feed)} · round {review.conversion.roundId} · answer {review.conversion.answer} ({review.conversion.decimals} decimals)</>, mono: true }]
      : []),
    ...(review.ens
      ? [{ label: "ENS name", value: <>{review.ens.name} on {review.ens.network} · registry {review.ens.registry}{ex(review.ens.registry)} · resolver {review.ens.resolver}{ex(review.ens.resolver)}</>, mono: true }]
      : []),
    ...(review.gasLimit ? [{ label: "Gas limit", value: review.gasLimit, mono: true }] : []),
    { label: "Approval digest", value: review.digest, mono: true },
    { label: "Values checked by", value: review.intentLayerVersion === "none" ? "Not checked by the intent layer: swaps and their approvals are not covered yet" : review.intentLayerVersion },
    ...(review.txHash ? [{ label: "Transaction", value: review.txHash, mono: true }] : []),
    ...(review.receipt ? [{ label: "Receipt", value: `${review.receipt.status} · block ${review.receipt.blockNumber} · gas ${review.receipt.gasUsed}` }] : []),
  ];
}

/**
 * An automatic payment waiting out its cancel window (AU-008): how long is left before it is signed, above "Don't
 * send", which stops it until then. The card above shows what is about to be paid.
 */
function PayCountdown({ at }: { at: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.ceil((at - now) / 1000));
  return (
    <p className="text-center text-[13.5px] font-medium text-ink-2" role="status" data-pay-countdown={seconds}>
      {seconds > 0 ? `Pays automatically in ${seconds} s. Press Don't send to stop it.` : "Paying now."}
    </p>
  );
}

function Actions({ review, ctx }: { review: TransferReview; ctx: CardContext }) {
  const walletName = useWalletName();
  const approvals = useApprovals();
  const hint = (text: string) => <p className="text-center text-[13.5px] text-ink-3">{text}</p>;
  const cancel = <Button label="Don't send" variant="ghost" data-action="cancel" data-id={review.proposalId} onClick={() => approvals.cancel(review.proposalId)} className="justify-self-center" />;
  if (review.state === "auto_authorised") {
    const payAt = review.execution?.payAt;
    return (
      <div className="grid gap-2">
        {review.execution?.heldForUser
          ? hint("Not paid: it could not be paid together with the others. Answer the question in the approval window.")
          : payAt !== undefined
            ? <PayCountdown at={payAt} />
            : hint(ctx.turnInProgress ? "Pays when the assistant's reply ends." : "Paying now.")}
        {cancel}
      </div>
    );
  }
  if (!isWaiting(review) && !ctx.busy) return null;
  if (ctx.inGroup) return hint("Sent with the group: use Send together above.");
  if (review.onlyInGroup) return <div className="grid gap-2">{hint("Sent together with its other half from the group card above: both happen in one transaction, or neither does.")}{cancel}</div>;
  const ticked = allConfirmed(review, ctx.confirmed);
  const ready = review.canProceed && ticked && !ctx.locked && !ctx.turnInProgress;
  // While it cannot be pressed for a reason that passes by itself, the button says what it waits for.
  const waitingFor = ctx.locked ? walletName : ctx.turnInProgress ? "the assistant" : null;
  const text = ctx.busy
    ? `Finish in ${walletName}. Nothing is sent until you confirm there.`
    : ctx.locked
      ? `Another transaction is open in ${walletName}. You can approve this one once it ends.`
      : ctx.turnInProgress
      ? "Wait for the assistant to finish its reply."
      : !ticked
        ? "Tick the values above to continue."
        : review.needsTokenAcknowledgement
          ? "Confirm the token above to continue."
          : !review.canProceed
              ? "This transfer cannot be approved."
              : `Nothing is sent until you confirm in ${walletName}.`;
  return (
    <div className="grid gap-2.5">
      <button
        type="button"
        className={cx(buttonClass("primary", "lg"), "w-full")}
        disabled={!ready}
        data-action="proceed"
        data-id={review.proposalId}
        data-digest={review.digest}
        onClick={() => void approvals.proceed(review.proposalId, review.digest)}
      >
        {ctx.busy && <span className="size-5 animate-spin rounded-full border-[2.5px] border-on-action/30 border-t-on-action" aria-hidden="true" />}
        {waitingFor ? `Waiting for ${waitingFor}` : `Approve and open ${walletName}`}
      </button>
      {hint(text)}
      {!ctx.busy && cancel}
    </div>
  );
}
