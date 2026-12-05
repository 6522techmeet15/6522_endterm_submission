import { useEffect, useEffectEvent, useMemo, useRef, useState, type ReactNode } from "react";
import { formatUnits } from "viem";
import { ANY_DELEGATE, formatExactDate, type ClaimTicket } from "#packages/core/automations/index.js";
import { delegationFrameworkFor } from "#packages/shared/config/delegation.js";
import { decodeContext } from "#packages/adapters/wallets/metamask/advanced-permissions.js";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { FIELD_CLASS } from "@/components/ui/field";
import { KeyValues } from "@/components/ui/key-values";
import {
  defaultClaimAmount,
  NO_CONNECTION_MESSAGE,
  NO_LINK_MESSAGE,
  parseClaimAmount,
  STATUS_BADGE,
  ticketFromText,
  ticketProblems,
  ticketRows,
  ticketStatus,
  trustedAsset,
  UNEXPECTED_MESSAGE,
  type ClaimDeps,
  type TicketRead,
} from "@/features/automations/lib/claim";
import {
  amountText,
  appClient,
  executionFor,
  outcomeMessage,
  payErrorMessage,
  redeemWithWallet,
  refusalMessage,
  simulateRedeem,
  streamReleased,
  streamSpent,
  streamTermsOf,
  type PayMessage,
} from "@/features/automations/lib/permission-pay";
import { APP_RPC_URL } from "@/features/transfers/lib/automation";
import { NETWORK, TOKENS } from "@/lib/config";
import { shortAddress } from "@/lib/format";
import { cx } from "@/lib/utils";
import { useChanges, useServices } from "@/providers/services-provider";

interface ClaimState {
  link: string;
  amount: string;
  read: TicketRead;
  stream: { readonly released: bigint; readonly spent: bigint } | null;
  /** Why the contracts would refuse a claim right now (already claimed, revoked…); null: it can be claimed. */
  blocked: string | null;
  busy: boolean;
  message: PayMessage | null;
}

function useClaim(deps: ClaimDeps, initialTicket: TicketRead | undefined) {
  const [s, setS] = useState<ClaimState>({ link: "", amount: "", read: null, stream: null, blocked: null, busy: false, message: null });
  const patch = (p: Partial<ClaimState>) => setS((prev) => ({ ...prev, ...p }));
  const queue = useRef(Promise.resolve());
  const nowSeconds = () => Math.floor((deps.now ?? Date.now)() / 1000);

  // Work runs one piece at a time, in order.
  const run = (fn: () => Promise<void>) => {
    queue.current = queue.current.then(async () => {
      patch({ busy: true });
      try {
        await fn();
      } catch {
        patch({ message: { tone: "negative", text: UNEXPECTED_MESSAGE } });
      } finally {
        patch({ busy: false });
      }
    });
  };

  /** What a stream link can take now: released by the signed terms, minus what was already claimed. */
  const refreshStream = async (ticket: ClaimTicket) => {
    const asset = trustedAsset(ticket, deps.setup);
    if (ticket.kind !== "stream" || !deps.rpcUrl || !asset) return null;
    let terms;
    try {
      // The payer's permission is last: the open claim step in front of it has no rules.
      terms = streamTermsOf(decodeContext(ticket.context).delegations.at(-1), asset, { maxAmount: BigInt(ticket.amount) });
    } catch {
      terms = null;
    }
    if (!terms) return void patch({ stream: null });
    const spent = await streamSpent(appClient(deps.rpcUrl, deps.setup.chainId), terms, ticket.delegationManager, ticket.permissionId);
    const stream = { released: streamReleased(terms, nowSeconds()), spent: spent ?? 0n };
    const amount = defaultClaimAmount(ticket, stream);
    patch({ stream, ...(amount !== null && amount > 0n ? { amount: formatUnits(amount, asset.decimals) } : {}) });
    return amount;
  };

  /** Asks the contracts, without sending anything, whether a claim would go through now. */
  const refresh = async (ticket: ClaimTicket) => {
    const released = await refreshStream(ticket);
    const asset = trustedAsset(ticket, deps.setup);
    const amount = ticket.kind === "stream" ? released : BigInt(ticket.amount);
    if (!asset || !deps.rpcUrl || !amount || ticketStatus(ticket, nowSeconds()) !== "active") return patch({ blocked: null });
    const execution = executionFor(asset, ticket.payee, amount);
    const reason = await simulateRedeem({ rpcUrl: deps.rpcUrl, chainId: deps.setup.chainId, delegationManager: ticket.delegationManager, context: ticket.context, execution }, ANY_DELEGATE).catch(() => null);
    const claimed = reason !== null && ticket.kind === "periodic" && /transfer-amount-exceeded/.test(reason.toLowerCase());
    patch({ blocked: reason === null ? null : claimed ? CLAIMED_MESSAGE : refusalMessage(reason) });
  };

  const claim = async (ticket: ClaimTicket, amountField: string) => {
    const asset = trustedAsset(ticket, deps.setup);
    if (!deps.wallet || !deps.rpcUrl || !asset) return;
    if (ticketProblems(ticket, deps.setup).length > 0 || ticketStatus(ticket, nowSeconds()) !== "active") return;
    const most = BigInt(ticket.amount);
    let amount = most;
    if (ticket.kind !== "periodic") {
      const parsed = parseClaimAmount(amountField, asset, most);
      if ("error" in parsed) return patch({ message: { tone: "negative", text: parsed.error } });
      amount = parsed.amount;
    }
    try {
      const outcome = await redeemWithWallet({
        rpcUrl: deps.rpcUrl,
        chainId: deps.setup.chainId,
        wallet: deps.wallet,
        delegationManager: ticket.delegationManager,
        context: ticket.context,
        execution: executionFor(asset, ticket.payee, amount),
      });
      patch({ message: outcomeMessage(outcome, `${amountText(asset, amount)} to ${shortAddress(ticket.payee)}`) });
    } catch (err) {
      patch({ message: { tone: "negative", text: payErrorMessage(err) } });
    }
    await refresh(ticket);
  };

  const open = (read: TicketRead) => {
    const ticket = read && "ticket" in read ? read.ticket : null;
    run(async () => {
      patch({ read, message: null, stream: null, blocked: null, amount: "" });
      if (ticket) await refresh(ticket);
    });
  };

  const start = useEffectEvent((read: TicketRead | undefined) => {
    if (read) open(read);
  });
  useEffect(() => start(initialTicket), [initialTicket]);

  return {
    s,
    patch,
    nowSeconds: nowSeconds(),
    openLink: () => open(ticketFromText(s.link) ?? { error: NO_LINK_MESSAGE }),
    claim: (ticket: ClaimTicket) => {
      patch({ message: null });
      run(() => claim(ticket, s.amount));
    },
  };
}

const CLAIMED_MESSAGE = "This payment was already claimed, so there is nothing to claim now. A repeating payment can be claimed again when its next period starts.";

const fieldClass = cx(FIELD_CLASS, "flex-1");
const hintClass = "text-[13.5px] text-ink-3";

/** What claiming needs: this network's setup, an RPC to ask the contracts, and the connected wallet. */
export function useReceiveDeps(): ClaimDeps {
  const { core } = useServices();
  useChanges(core.changes);
  return useMemo(
    () => ({
      setup: {
        chainId: NETWORK.chainId,
        networkName: NETWORK.name,
        delegationManager: delegationFrameworkFor(NETWORK.key).delegationManager,
        tokens: TOKENS,
        nativeSymbol: NETWORK.currencySymbol,
      },
      rpcUrl: APP_RPC_URL,
      ...(NETWORK.blockExplorerUrl ? { explorerUrl: NETWORK.blockExplorerUrl } : {}),
      wallet: core.walletAdapter,
    }),
    [core.walletAdapter],
  );
}

function Field({ id, label, children, hint }: { id: string; label: string; children: ReactNode; hint?: string }) {
  return (
    <div className="grid min-w-0 gap-1.5">
      <label htmlFor={id} className="text-[14px] text-ink-3">
        {label}
      </label>
      <div className="flex flex-wrap gap-2">{children}</div>
      {hint && <p className={hintClass}>{hint}</p>}
    </div>
  );
}

const external = (href: string, text: string) => (
  <a href={href} target="_blank" rel="noopener noreferrer" className="text-jade underline-offset-2 hover:underline">
    {text}
  </a>
);

/**
 * Receive a payment: open a claim link and claim it from the connected wallet, which pays the fee.
 * The money goes only to the link's payee. Only the user's own click on Claim sends anything.
 */
export function ReceivePayment({ deps, initialTicket }: { deps: ClaimDeps; initialTicket?: TicketRead }) {
  return <TicketStep claim={useClaim(deps, initialTicket)} deps={deps} />;
}

type Claim = ReturnType<typeof useClaim>;

function TicketStep({ claim, deps }: { claim: Claim; deps: ClaimDeps }) {
  const { s, patch } = claim;
  return (
    <section className="grid gap-4">
      <Field id="claim-link-text" label="Claim link" hint="The money goes to the address the payer chose. You pay the network fee.">
        <input id="claim-link-text" name="link" autoComplete="off" spellCheck={false} placeholder="Paste the link the payer sent you" className={fieldClass} value={s.link} onChange={(e) => patch({ link: e.target.value })} />
        <Button label="Open link" disabled={s.busy} onClick={claim.openLink} className="h-12" />
      </Field>
      {!deps.rpcUrl ? (
        <Callout tone="negative" title={NO_CONNECTION_MESSAGE} alert />
      ) : s.read && "error" in s.read ? (
        <Callout tone="negative" title={s.read.error} alert />
      ) : s.read ? (
        <Ticket claim={claim} deps={deps} ticket={s.read.ticket} />
      ) : null}
    </section>
  );
}

function Ticket({ claim, deps, ticket }: { claim: Claim; deps: ClaimDeps; ticket: ClaimTicket }) {
  const { s, patch } = claim;
  const problems = ticketProblems(ticket, deps.setup);
  const asset = trustedAsset(ticket, deps.setup);
  if (problems.length > 0 || !asset) return <Callout tone="negative" title="This link cannot be claimed here" items={problems} alert />;
  const status = ticketStatus(ticket, claim.nowSeconds);
  const [statusText, tone] = status === "active" && s.blocked ? (["Nothing to claim now", "neutral"] as const) : STATUS_BADGE[status];
  const most = BigInt(ticket.amount);
  const rows = ticketRows(ticket, asset, deps.explorerUrl).map((r) => ({
    label: r.label,
    mono: r.mono === true,
    value: r.href ? (
      <>
        {r.text} {external(r.href, "View on explorer")}
      </>
    ) : (
      r.text
    ),
  }));
  return (
    <>
      <div>
        <Badge tone={tone}>{statusText}</Badge>
      </div>
      <KeyValues rows={rows} />
      {status === "not_started" && <Callout tone="neutral" title={`This can be claimed from ${formatExactDate(ticket.startTime)}. Come back then and press Claim.`} />}
      {status === "ended" && <Callout tone="negative" title={`This permission ended on ${formatExactDate(ticket.expiry)}, so it can no longer be claimed. Ask the payer for a new one.`} />}
      {status === "active" && s.blocked && <Callout tone="neutral" title={s.blocked} />}
      {status === "active" &&
        !s.blocked &&
        (ticket.kind === "periodic" ? (
          <p className={hintClass}>Claim takes {amountText(asset, most)}.</p>
        ) : (
          <Field
            id="claim-amount"
            label={`Amount to claim (${asset.symbol})`}
            {...(ticket.kind === "stream"
              ? {
                  hint: s.stream
                    ? `Released and not claimed yet: about ${amountText(asset, defaultClaimAmount(ticket, s.stream) ?? 0n)}.`
                    : "The app could not read how much the stream has released; a claim above it is refused before anything is sent.",
                }
              : {})}
          >
            <input id="claim-amount" name="amount" inputMode="decimal" autoComplete="off" className={fieldClass} value={s.amount} onChange={(e) => patch({ amount: e.target.value })} />
          </Field>
        ))}
      <div>
        <Button
          label={s.busy ? "Claiming…" : "Claim"}
          variant="primary"
          disabled={status !== "active" || !!s.blocked || !deps.wallet || s.busy}
          onClick={(e) => {
            // Only a real click claims; a script on the page cannot press it for the user.
            if (e.nativeEvent.isTrusted) claim.claim(ticket);
          }}
        />
      </div>
      {s.message && <ClaimMessage message={s.message} explorerUrl={deps.explorerUrl} />}
    </>
  );
}

const MESSAGE_TONES = { positive: "text-jade", caution: "text-amber", negative: "text-coral" } as const;

function ClaimMessage({ message, explorerUrl }: { message: PayMessage; explorerUrl?: string | undefined }) {
  const { hash } = message;
  return (
    <p role={message.tone === "negative" ? "alert" : "status"} className={cx("text-[14px] [overflow-wrap:anywhere]", MESSAGE_TONES[message.tone])}>
      {message.text}
      {hash && " "}
      {hash && (explorerUrl && /^0x[0-9a-fA-F]{64}$/.test(hash) ? external(`${explorerUrl}/tx/${hash}`, "View the transaction") : <span className="text-[13px] tracking-[0.01em]">{hash}</span>)}
    </p>
  );
}
