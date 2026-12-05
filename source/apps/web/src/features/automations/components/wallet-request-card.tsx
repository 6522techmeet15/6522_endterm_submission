import type { WalletRequest, WalletRequestState, WalletRequestView } from "#packages/core/automations/index.js";
import { Badge } from "@/components/ui/badge";
import { Button, buttonClass, CopyButton } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { Disclosure, SafeDisclosure } from "@/components/ui/disclosure";
import { KeyValues, type KeyValue } from "@/components/ui/key-values";
import { Icon } from "@/components/ui/icon";
import { Mark } from "@/components/ui/orb";
import { TickBox } from "@/components/ui/tick-box";
import { FEATURES } from "@/features/automations/components/feature-mark";
import { awaitsNetwork, UPGRADE } from "@/features/automations/lib/automations";
import { Checks, foldedChecksLabel } from "@/features/transfers/components/transfer-card";
import { useWalletInfo } from "@/features/wallet/hooks/use-wallet-info";
import { canUpgradeToSmartAccount } from "@/features/wallet/lib/wallet";
import { chainName, NETWORK } from "@/lib/config";
import { cx, type Tone } from "@/lib/utils";
import { useAutomations, useServices } from "@/providers/services-provider";

type Method = WalletRequest["method"];

const METHOD_TEXT: Record<Method, string> = {
  wallet_requestExecutionPermissions: "MetaMask permission",
  wallet_sendCalls: "One wallet confirmation, all or nothing",
  wallet_watchAsset: "Wallet token list",
  app_key_ticket: "Inside your spend limit, no MetaMask screen",
};
const STATE_TEXT: Record<WalletRequestState, [string, Tone]> = {
  waiting_for_user: ["Waiting for you", "caution"],
  in_wallet: ["With your wallet", "accent"],
  done: ["Done", "positive"],
  rejected: ["Rejected in your wallet", "negative"],
  failed: ["Did not go through", "negative"],
  dismissed: ["Dismissed", "neutral"],
};
const WAITING_HINT: Record<Method, string> = {
  wallet_requestExecutionPermissions: "Nothing is granted until you approve on MetaMask's own screen, which shows the exact terms.",
  wallet_sendCalls: "Nothing is sent until you approve on your wallet's own screen. Either every step goes through or none does.",
  wallet_watchAsset: "Your wallet asks you before it shows the token.",
  app_key_ticket: "MetaMask does not open: the app's key signs this payment inside your spend limit.",
};
const DONE_TEXT: Record<Method, string> = {
  wallet_requestExecutionPermissions: "MetaMask granted this permission.",
  wallet_sendCalls: "Your wallet sent it and the network confirmed it.",
  wallet_watchAsset: "Your wallet now shows this token.",
  app_key_ticket: "Set up inside your spend limit. MetaMask was not needed.",
};
const LOCKED_HINT = "Wait until the assistant's reply and any open wallet request have finished.";
/** What the card says before its permission can go: the account needs MetaMask's smart account first. */
const UPGRADE_FIRST = {
  idle: "This needs MetaMask's smart account. Press Upgrade to smart account and approve on MetaMask's screen; once the upgrade has gone through, Open MetaMask works.",
  in_wallet: "Approve the upgrade on MetaMask's own screen.",
  confirming: "MetaMask sent the upgrade. Waiting until the network confirms it and your account reads as a smart account; this card updates by itself.",
} as const;
/** Why a permission's Open MetaMask is off when the account is not one the upgrade can fix. */
const NOT_READY_HINT = {
  checking: "Checking whether your account is MetaMask's smart account…",
  other: "This needs MetaMask's smart account, and the connected account is not one on this network. Check your account and network at the top right.",
} as const;
const REJECTED = "You rejected this in your wallet, so nothing was done. Ask the assistant again if that was a mistake.";
const FAILED = "This did not go through. Check your wallet's activity list, then ask the assistant again if you still want it.";
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
/** Shown up front, as the transfer card shows the amount and the recipient. Everything else is one click away under Details. */
const FRONT = new Set(["To", "Recipients", "Amount", "Budget", "Limit", "Total", "Token", "Permission", "Starts", "Can be paid from", "Ends"]);
/** Something not done, not checked or not used: never folded away. */
const WARN = new Set(["Not checked", "Not in this request", "Not moved", "Not saved", "Rules not read", "Older approvals", "Spend limit not used"]);

/** A MetaMask request the agent (or the user's form) prepared. Every text is code-written, except the marked agent note. */
export function WalletRequestCard({ requestId, framed = true }: { requestId: string; framed?: boolean }) {
  const automations = useAutomations();
  let view: WalletRequestView;
  try {
    view = automations.service!.get(requestId);
  } catch {
    return null;
  }
  const [stateText, tone] = STATE_TEXT[view.state];
  const network = chainName(automations.service!.chainIdOf(requestId));
  const steps = view.request.method === "wallet_sendCalls" ? view.request.callLabels : [];
  const error = automations.errors.get(requestId);
  const rows: KeyValue[] = view.details.map((d) => ({ label: d.label, value: d.value }));
  const front = rows.filter((r) => FRONT.has(r.label) || WARN.has(r.label));
  const more: KeyValue[] = [{ label: "Worst case", value: view.worstCase }, ...rows.filter((r) => !front.includes(r))];
  const checks = view.checks ?? [];
  const passed = checks.length > 0 && checks.every((c) => c.status === "pass" || c.status === "skipped");
  // Without a who/how-much/when row (an upgrade, say) the summary is what the card says, so it stays up front.
  const summary = <p className="text-ink-2">{view.summary}</p>;
  const details = (
    <div className="grid gap-4">
      {front.length > 0 && summary}
      <KeyValues rows={more} />
      <Checks checks={checks} />
    </div>
  );
  return (
    <article id={`wallet-request-${view.requestId}`} data-wallet-request={view.requestId} aria-label={view.title} className={cx("wallet-request grid min-w-0 gap-5", framed && "rounded-[24px] bg-sheet p-5 shadow-float")}>
      <header className="flex items-center gap-3">
        <Mark size="sm">
          <Icon name={FEATURES[view.feature].icon} className="size-[18px]" />
        </Mark>
        <p className="flex-1 text-[13.5px] text-ink-3">
          {FEATURES[view.feature].label} · {METHOD_TEXT[view.request.method]}
        </p>
        <Badge tone={tone}>{stateText}</Badge>
      </header>
      {(framed || front.length === 0) && (
        <div className="grid gap-1">
          {/* Unframed, the approval window or the Activity row above it already shows the title. */}
          {framed && <p className="font-display text-[20px]/7 font-semibold tracking-[-0.01em] [overflow-wrap:anywhere]">{view.title}</p>}
          {front.length === 0 && summary}
        </div>
      )}
      {/* The network is always on the card, as on the transfer card: the page can switch networks, and on Ethereum it is real money. */}
      <KeyValues rows={[{ label: "Network", value: network }, ...front]} />
      {steps.length > 0 && (
        <section className="grid gap-2" aria-label="What your wallet will be asked to send">
          <p className="text-[14px] text-ink-3">{steps.length === 1 ? "1 step" : `${steps.length} steps, all or nothing`}</p>
          <ol className="grid list-decimal gap-1 pl-5">
            {steps.map((label, i) => (
              <li key={i}>{label}</li>
            ))}
          </ol>
        </section>
      )}
      <Ticks view={view} />
      {view.untrustedAgentNote && <p className="text-[13.5px] text-ink-3 [overflow-wrap:anywhere]">Note from the assistant, not checked by ETHPS: {view.untrustedAgentNote}</p>}
      {/* The checks open only on the user's click, as on every card; the closed line counts any that did not pass. */}
      {passed ? <SafeDisclosure title="Checks passed">{details}</SafeDisclosure> : <Disclosure summary={foldedChecksLabel("Details", checks)}>{details}</Disclosure>}
      <Result view={view} />
      {error && <Callout tone="negative" title={error} alert />}
      <Actions view={view} />
    </article>
  );
}

/** Values that did not come from the user: each needs the user's own tick before Open MetaMask. */
function Ticks({ view }: { view: WalletRequestView }) {
  const automations = useAutomations();
  if (!view.confirmations?.length || view.state !== "waiting_for_user") return null;
  const ticked = automations.ticked(view.requestId);
  return (
    <fieldset className="grid gap-2">
      <legend className="mb-2 font-semibold">Check these values yourself</legend>
      {view.confirmations.map((c) => (
        <TickBox key={c.field} text={c.prompt} data-confirm={c.field} checked={ticked.has(c.field)} onTick={(on) => automations.tick(view.requestId, c.field, on)} />
      ))}
    </fieldset>
  );
}

function Result({ view }: { view: WalletRequestView }) {
  const automations = useAutomations();
  const r = view.result;
  const rows: KeyValue[] = [];
  if (r?.permission) {
    rows.push({ label: "Permission ID", value: r.permission.permissionId, mono: true });
    rows.push(
      r.ticket
        ? {
            label: "Who may use it",
            value: `This app's own key (Pay now), and anyone with the claim link. ${view.request.method === "app_key_ticket" && view.request.ticket.periodSeconds !== undefined ? "It pays at most its amount each period." : "It pays once."}`,
          }
        : r.claimLink
          ? { label: "Who may use it", value: "This app's own key (Pay now), and anyone with the claim link" }
          : { label: "Who may use it", value: r.permission.delegate, mono: true },
    );
  }
  if (r?.batchId) rows.push({ label: "Wallet batch", value: r.batchId, mono: true });
  const txs: KeyValue[] = (r?.transactionHashes ?? []).map((hash) => ({ label: "Transaction", value: <TxLink hash={hash} />, mono: true }));
  const failed = view.state === "rejected" || view.state === "failed";
  return (
    <>
      {view.state === "done" && <Callout tone="positive" title={DONE_TEXT[view.request.method]} {...(r?.savedForAutomaticPayments ? { body: "Saved for automatic payments: when they are on, the assistant's transfers inside this limit are paid without a click." } : {})} />}
      {view.state === "done" && r?.savedForAutomaticPayments === false && (
        <Callout tone="caution" title="Automatic payments will not use this limit" body="What MetaMask granted did not match what the app asked for. Revoke it in Activity, then ask the assistant again." />
      )}
      {view.state === "dismissed" && !r?.error && <p className="text-[14px] text-ink-3">Dismissed. Nothing was sent to your wallet.</p>}
      {txs.length > 0 && <KeyValues rows={txs} />}
      {rows.length > 0 && (
        <Disclosure summary="Technical details">
          <KeyValues rows={rows} />
        </Disclosure>
      )}
      {r?.permission && r.permission.unreadRules.length > 0 && <Callout tone="caution" title="MetaMask added rules the app could not read" items={r.permission.unreadRules} alert />}
      {r?.claimLink && (
        <div className="grid justify-items-start gap-2">
          <p className="text-[14px] text-ink-2">Send this link to the recipient. They press Claim when a payment is due and pay the network fee; the money goes only to them.</p>
          <CopyButton label="Copy claim link" value={r.claimLink} size="sm" {...(r.ticket ? { onCopied: () => automations.shared(r.ticket!.ticketId) } : {})} />
        </div>
      )}
      {r?.error ? <Callout tone={failed ? "negative" : "neutral"} title={r.error.message} items={r.error.details ?? []} alert={failed} /> : failed && <Callout tone="negative" title={view.state === "rejected" ? REJECTED : FAILED} alert />}
    </>
  );
}

function TxLink({ hash }: { hash: string }) {
  const base = NETWORK.blockExplorerUrl;
  if (!base || !TX_HASH.test(hash)) return <>{hash}</>;
  return (
    <>
      {hash}{" "}
      <a href={`${base}/tx/${hash}`} target="_blank" rel="noopener noreferrer" className="underline">
        View on explorer
      </a>
    </>
  );
}

function Actions({ view }: { view: WalletRequestView }) {
  const automations = useAutomations();
  const busy = automations.busy === view.requestId;
  if (view.state === "waiting_for_user") {
    return view.request.method === "wallet_requestExecutionPermissions" ? <PermissionWaiting view={view} /> : <Waiting view={view} blocked={null} />;
  }
  if (view.state !== "in_wallet") return null;
  const sent = awaitsNetwork(view);
  return (
    <div className="flex items-center justify-between gap-3">
      <Hint text={sent ? "Your wallet sent it. Waiting for the network to confirm it; this card updates by itself." : "Your wallet's screen is open. Approve or reject it there."} />
      {sent && <Button label="Check again" size="sm" disabled={busy} onClick={() => void automations.check(view.requestId)} />}
    </div>
  );
}

/** Why a waiting card's Open MetaMask is off: the account needs the upgrade, is still being read, or cannot take it. */
type Blocked = "upgrade" | keyof typeof NOT_READY_HINT | null;

/**
 * A MetaMask permission needs MetaMask's smart account. Open MetaMask turns on only when the account, read live from
 * the network, is one; on a plain account the card offers the upgrade first (#366). The page checks the account again
 * before MetaMask is asked (service.ts #assertSmartAccount).
 */
function PermissionWaiting({ view }: { view: WalletRequestView }) {
  const { wallet } = useServices();
  const state = useWalletInfo();
  const info = state.status === "ready" ? state.info : null;
  const blocked: Blocked = !info ? "checking" : info.metamaskSmartAccount ? null : canUpgradeToSmartAccount(info, wallet.metaMask) ? "upgrade" : "other";
  return <Waiting view={view} blocked={blocked} />;
}

/** A card waiting for the user: Open MetaMask (or Approve), and before it the upgrade when the account needs one. */
function Waiting({ view, blocked }: { view: WalletRequestView; blocked: Blocked }) {
  const automations = useAutomations();
  const busy = automations.busy === view.requestId;
  const locked = automations.locked;
  const name = view.walletName ?? "MetaMask";
  const ticket = view.request.method === "app_key_ticket";
  const hint = blocked === "checking" || blocked === "other" ? NOT_READY_HINT[blocked] : locked && !busy ? LOCKED_HINT : WAITING_HINT[view.request.method];
  return (
    <div className="grid gap-2.5 text-center">
      {blocked === "upgrade" && <UpgradeFirst />}
      <button type="button" className={cx(buttonClass(blocked ? "secondary" : "primary", "lg"), "w-full")} disabled={locked || blocked !== null} data-action="wallet-request-confirm" onClick={() => void automations.open(view.requestId)}>
        {ticket ? (busy ? "Signing…" : "Approve") : busy ? `${name[0]!.toUpperCase()}${name.slice(1)} is open` : `Open ${name}`}
      </button>
      {blocked !== "upgrade" && <Hint text={hint} />}
      <Button label="Dismiss" variant="ghost" disabled={locked} data-action="wallet-request-dismiss" onClick={() => automations.dismiss(view.requestId)} className="justify-self-center" />
    </div>
  );
}

/**
 * The upgrade this permission needs, in one step: the button opens MetaMask's own screen at once (Automations.upgrade).
 * It stays off while MetaMask has the upgrade, the network is confirming it or the account is read to see it changed,
 * so there is never a second one, and waits for the same lock as Open MetaMask: one wallet screen at a time. Rejected
 * or failed, it says why and works again.
 */
function UpgradeFirst() {
  const automations = useAutomations();
  const upgrading = automations.upgrading;
  const error = automations.errors.get(UPGRADE);
  return (
    <>
      <div className="text-left">
        <Callout tone="caution" title="Upgrade to a smart account first" body={UPGRADE_FIRST[upgrading ?? "idle"]} />
      </div>
      <button type="button" className={cx(buttonClass("primary", "lg"), "w-full")} disabled={automations.locked || upgrading !== null} data-action="wallet-request-upgrade" onClick={() => void automations.upgrade()}>
        {upgrading ? "Upgrading…" : "Upgrade to smart account"}
      </button>
      {error && !upgrading && <p role="alert" className="text-[13.5px] text-coral">{error}</p>}
      {automations.locked && !upgrading && <Hint text={LOCKED_HINT} />}
    </>
  );
}

function Hint({ text }: { text: string }) {
  return <p className="text-[13.5px] text-ink-3">{text}</p>;
}
