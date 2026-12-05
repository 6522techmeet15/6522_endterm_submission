import { useState } from "react";
import { Address } from "@/components/ui/address";
import { Button, CopyButton } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { Field, FIELD_CLASS, Hint } from "@/components/ui/field";
import { SettingGroup, SettingRow } from "@/components/ui/setting-row";
import type { ControlAction, ZkapiClient, ZkapiWithdrawal, ZkapiWithdrawQuote } from "@/features/system/lib/control";
import { ethText, sendAtLeast, withdrawalUnderWay, zkapiStage, type ZkapiStage } from "@/features/system/lib/zkapi";
import { addressQrDataUrl } from "@/features/wallet/lib/wallet";
import { cx } from "@/lib/utils";

const FAUCET = "https://cloud.google.com/application/web3/faucet/ethereum/sepolia";
const EXPLORER = "https://sepolia.etherscan.io";
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

type Panel = "add" | "withdraw" | "password" | null;

/**
 * Settings: the zkAPI client ETHPS runs for the zkapi model (scripts/ethps/zkapi-client.mjs), under its own heading.
 * The deposit that pays the model is always shown; Add money shows where to send Sepolia test ETH (and opens Send
 * from the user's wallet through `onPay`, checked and approved like any payment), Withdraw takes the whole deposit
 * back after a quote the user approves, and Change password replaces zkAPI's access password. `act` sends a change
 * to the control server; `myAddress` is the wallet connected in the page, offered as the withdrawal's destination.
 */
export function ZkapiSection({
  zk,
  busy,
  act,
  onPay,
  myAddress,
}: {
  zk: ZkapiClient;
  busy: boolean;
  act: (action: ControlAction, body?: Record<string, unknown>) => void;
  onPay?: ((to: string) => void) | undefined;
  myAddress?: string | null | undefined;
}) {
  const stage = zkapiStage(zk);
  const underWay = withdrawalUnderWay(zk);
  // What opens by itself: the password form when there is none, funding while no deposit is open, a withdrawal in progress.
  const auto: Panel = stage === "password" ? "password" : underWay ? "withdraw" : stage === "funding" ? "add" : null;
  // "closed": the user closed a panel that opens by itself, so a click on its button always does something.
  const [chosen, setChosen] = useState<Panel | "closed">(null);
  const panel = chosen === "closed" ? null : (chosen ?? auto);
  const toggle = (p: Exclude<Panel, null>) => setChosen(panel === p ? "closed" : p);
  const working = stage === "active" || stage === "funding" || stage === "depositing" || stage === "attention";
  const balance = ethText(zk.wallet?.balanceGwei, "gwei");

  return (
    <SettingGroup title="zkAPI" id="system-zkapi">
      <SettingRow
        data-zkapi={stage}
        title={TITLES[stage]}
        sub={subText(zk, stage, underWay)}
        below={
          <>
            {working && (
              <div className="flex flex-wrap gap-2">
                <Button label="Add money" size="sm" variant={panel === "add" ? "primary" : "secondary"} aria-expanded={panel === "add"} data-action="zkapi-add" onClick={() => toggle("add")} />
                <Button
                  label="Withdraw"
                  size="sm"
                  variant={panel === "withdraw" ? "primary" : "secondary"}
                  aria-expanded={panel === "withdraw"}
                  disabled={!zk.wallet?.funded && !underWay}
                  data-action="zkapi-withdraw"
                  onClick={() => toggle("withdraw")}
                />
                <Button label="Change password" size="sm" variant="ghost" aria-expanded={panel === "password"} data-action="zkapi-change-password" onClick={() => toggle("password")} />
              </div>
            )}
            {panel === "password" && (
              <PasswordForm
                busy={busy}
                saved={zk.passwordSaved}
                onSave={(password) => {
                  setChosen(null);
                  act("/zkapi/password", { password });
                }}
                onCancel={zk.passwordSaved ? () => setChosen(null) : undefined}
              />
            )}
            {panel === "add" && (zk.funding ? <AddMoney zk={zk} onPay={onPay} /> : <NoFundingAddress loading={Boolean(zk.fundingLoading)} />)}
            {panel === "withdraw" && <Withdraw zk={zk} act={act} myAddress={myAddress} />}
            {stage === "attention" && zk.funding && <Callout tone="caution" title="The deposit needs attention." body={`${zk.funding.message} The client's lines in the terminal (or ./ethps status) say more.`} />}
          </>
        }
      >
        <div className="grid justify-items-end text-right">
          <span className={cx("text-[17px] font-semibold tabular-nums", !balance && "text-ink-3")} data-zkapi-balance>
            {balance ? `${balance} ETH` : "—"}
          </span>
          <span className="text-[12.5px] text-ink-3">{balance ? "in the deposit (Sepolia)" : "no deposit"}</span>
        </div>
      </SettingRow>
    </SettingGroup>
  );
}

const TITLES: Record<ZkapiStage, string> = {
  unsupported: "Not available on this computer",
  "not-installed": "The client is not installed",
  password: "Needs zkAPI's access password",
  starting: "The client is starting…",
  funding: "Waiting for a deposit",
  depositing: "Waiting for confirmation…",
  active: "Ready",
  attention: "The deposit needs attention",
};

function subText(zk: ZkapiClient, stage: ZkapiStage, underWay: boolean): string {
  if (underWay) return "A withdrawal of the deposit is under way. The chat cannot use zkAPI until a new deposit is open.";
  switch (stage) {
    case "unsupported":
      return "ETHPS has no zkAPI client for this computer yet. Run a zkAPI client yourself and set [model.zkapi] base_url to it, or choose another model.";
    case "not-installed":
      return "Run ./ethps setup again: it downloads the client (it needs gh, logged in).";
    case "password":
      return "zkAPI's Sepolia deployment asks for a shared access password. It is saved on this computer only and never shown again.";
    case "starting":
      return "The first start prepares the client's wallet, which takes up to a minute. Until it has a deposit, the chat shows an error.";
    case "funding":
      return "The chat's model is paid from a private deposit of Sepolia test ETH. Add money to open it.";
    case "depositing":
      return "The ETH arrived. The client is opening its private deposit, which waits for confirmation on Sepolia: this takes a few minutes. Until then, chat messages fail.";
    case "active":
      return `Each message is paid from the deposit; nobody can tell which deposit paid for which message.${zk.wallet?.pendingSettlement ? " The last messages' cost is still being settled." : ""}`;
    case "attention":
      return "The client stopped before its deposit opened.";
  }
}

function PasswordForm({ busy, saved, onSave, onCancel }: { busy: boolean; saved: boolean; onSave: (password: string) => void; onCancel?: (() => void) | undefined }) {
  const [password, setPassword] = useState("");
  return (
    <form
      className="grid justify-items-start gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (!password.trim()) return;
        onSave(password.trim());
        setPassword("");
      }}
    >
      <Field id="zkapi-password" label={saved ? "New access password" : "zkAPI Sepolia access password"} hint={<Hint>Saving it (re)starts the zkAPI client and the chat server.</Hint>}>
        <input id="zkapi-password" type="password" autoComplete="off" spellCheck={false} className={FIELD_CLASS} value={password} onChange={(e) => setPassword(e.target.value)} />
      </Field>
      <div className="flex gap-2">
        <Button label="Save and start" size="sm" variant="primary" type="submit" disabled={busy || !password.trim()} data-action="zkapi-save-password" />
        {onCancel && <Button label="Cancel" size="sm" variant="ghost" onClick={onCancel} />}
      </div>
    </form>
  );
}

const PANEL = "grid justify-items-start gap-3 rounded-2xl bg-well p-4";

/** Add money before the client has given its funding address: never an empty panel. */
function NoFundingAddress({ loading }: { loading: boolean }) {
  return (
    <section aria-label="Add money to the zkAPI deposit" className={PANEL} aria-live="polite" data-zkapi-funding={loading ? "loading" : "missing"}>
      <p className="text-[14.5px]">
        {loading
          ? "Getting the funding address from the zkAPI client… It reads Sepolia first, which can take up to a minute."
          : "The zkAPI client did not give its funding address. Wait a minute; if it still does not show, click Restart in Settings > System."}
      </p>
    </section>
  );
}

/** Where to send Sepolia test ETH: a new deposit, or (with one open) the next one, since a deposit cannot be topped up. */
function AddMoney({ zk, onPay }: { zk: ZkapiClient; onPay?: ((to: string) => void) | undefined }) {
  const funding = zk.funding!;
  const qr = addressQrDataUrl(funding.address);
  const open = Boolean(zk.wallet?.funded);
  const need = open ? null : sendAtLeast(funding.sendWei);
  const deposit = ethText(funding.depositGwei, "gwei");
  const waiting = ethText(funding.ethBalanceWei, "wei");
  const arrived = Boolean(waiting && waiting !== "0");
  return (
    <section aria-label="Add money to the zkAPI deposit" className={PANEL}>
      {open ? (
        <p className="text-[14.5px]">
          zkAPI keeps one deposit at a time and <strong>cannot add to an open one</strong>. ETH sent to this address waits there and goes into the <strong>next</strong> deposit, which the client opens
          by itself once this one is withdrawn. To add money now: send it here, then Withdraw to this same address, so what is left goes into the new deposit as well.
        </p>
      ) : (
        <p className="text-[14.5px]">
          {need ? (
            <>
              Send <strong>at least {need} Sepolia ETH{arrived ? " more" : ""}</strong> to this address for the deposit{deposit ? ` (${deposit} ETH)` : ""} and its network fee.
            </>
          ) : (
            <>Send Sepolia ETH to this address: the deposit{deposit ? ` (${deposit} ETH)` : ""} and a little more for its network fee.</>
          )}{" "}
          The client opens the deposit by itself once it arrives, which then takes a few minutes to be confirmed; anything above that goes in too.
        </p>
      )}
      <p className="text-[13.5px] font-semibold">Sepolia test ETH only, never mainnet ETH.</p>
      {qr && <img src={qr} alt="The funding address as a QR code" className="rounded-[20px] bg-white p-2 [image-rendering:pixelated]" />}
      <Address address={funding.address} />
      <div className="flex flex-wrap gap-2">
        {onPay && <Button label="Send from my wallet" size="sm" variant="primary" data-action="zkapi-fund" onClick={() => onPay(funding.address)} />}
        <CopyButton value={funding.address} label="Copy address" variant="secondary" />
      </div>
      {onPay && (
        <p className="text-[13.5px] text-ink-2">
          Send from my wallet opens Send with this address filled in{need ? `: enter ${need} ETH or more` : ""}; it is checked and approved like any payment. Anyone can then see on chain that your
          wallet funded the deposit (not what it pays for). For more privacy, send from another wallet or a faucet.
        </p>
      )}
      {waiting && waiting !== "0" && <p className="text-[13.5px] text-ink-2">At this address now: {waiting} ETH{open ? " (for the next deposit)" : ""}.</p>}
      <a href={FAUCET} target="_blank" rel="noopener noreferrer" className="text-[13.5px] text-jade hover:underline">
        No Sepolia ETH? A faucet gives some ↗
      </a>
    </section>
  );
}

/**
 * Withdraw the whole deposit: an address, then a quote (which sets the deposit aside for this withdrawal and cannot be
 * undone), then the user's approval of the quote's fee; then its progress until the ETH arrives.
 */
function Withdraw({ zk, act, myAddress }: { zk: ZkapiClient; act: (action: ControlAction, body?: Record<string, unknown>) => void; myAddress?: string | null | undefined }) {
  const job = zk.withdraw ?? null;
  const reserved = zk.withdrawal && zk.withdrawal.phase !== "ready" && zk.withdrawal.phase !== "no_note" ? zk.withdrawal : null;
  const [destination, setDestination] = useState("");
  const [sure, setSure] = useState(false);
  const balance = ethText(zk.wallet?.balanceGwei ?? zk.withdrawal?.privateGwei, "gwei");

  if (job?.step === "quoting") return <section className={PANEL}>Asking the zkAPI client for a quote… (up to a minute)</section>;
  if (job?.step === "quoted" && job.quote) return <QuoteView quote={job.quote} onApprove={() => act("/zkapi/withdraw/approve", { quoteId: job.quote!.id })} />;
  if (job?.step === "withdrawing") return <Progress state={job.state} text={job.text} />;
  if (job?.step === "done") {
    const got = ethText(job.state?.receivedWei, "wei");
    return (
      <section className={PANEL} role="status">
        <p className="text-[14.5px] text-jade">
          Withdrawn{got ? `: ${got} ETH arrived` : ""} at {job.quote?.destination ?? "the address"}. The deposit is closed; the client restarts and opens a new one when you add money.
        </p>
        <Button label="OK" size="sm" onClick={() => act("/zkapi/withdraw/dismiss")} />
      </section>
    );
  }
  // A withdrawal the client already follows (approved earlier, or before ETHPS restarted).
  if (reserved && reserved.phase !== "quoted" && reserved.phase !== "waiting_settlement") return <Progress state={reserved} text={reserved.message} />;

  const fixed = reserved?.destination ?? null; // a reserved withdrawal keeps its address
  const to = fixed ?? destination.trim();
  const valid = ADDRESS.test(to);
  return (
    <section aria-label="Withdraw the zkAPI deposit" className={PANEL}>
      {job?.step === "failed" && <Callout tone="negative" title="The withdrawal did not go through." body={job.text} />}
      {fixed ? (
        <p className="text-[14.5px]">
          This deposit is set aside for a withdrawal to <strong className="break-all">{fixed}</strong>. Get a fresh quote to finish it.
        </p>
      ) : (
        <>
          <p className="text-[14.5px]">Withdraw takes the whole deposit{balance ? ` (about ${balance} ETH)` : ""} back to an address. Its network fee is taken from it, so no other ETH is needed.</p>
          <Field id="zkapi-withdraw-to" label="Send it to">
            <input id="zkapi-withdraw-to" className={FIELD_CLASS} placeholder="0x…" spellCheck={false} autoComplete="off" value={destination} onChange={(e) => setDestination(e.target.value)} />
          </Field>
          <div className="flex flex-wrap gap-2">
            {myAddress && <Button label="My wallet" size="sm" variant="ghost" onClick={() => setDestination(myAddress)} />}
            {zk.funding && <Button label="The funding address (into the next deposit)" size="sm" variant="ghost" onClick={() => setDestination(zk.funding!.address)} />}
          </div>
          {to && !valid && <p className="text-[13.5px] text-coral">That is not an Ethereum address (0x and 40 hexadecimal characters).</p>}
          <label className="flex items-start gap-2 text-[14px]">
            <input type="checkbox" className="mt-1" checked={sure} onChange={(e) => setSure(e.target.checked)} />
            <span>
              I understand that getting a quote sets the whole deposit aside for this withdrawal and <strong>cannot be undone</strong>: from then on the chat cannot use zkAPI until a new deposit is open.
            </span>
          </label>
        </>
      )}
      <Button
        label={fixed ? "Get a fresh quote" : "Get a quote"}
        size="sm"
        variant="primary"
        disabled={!valid || (!fixed && !sure)}
        data-action="zkapi-withdraw-quote"
        onClick={() => act("/zkapi/withdraw/quote", { destination: to })}
      />
    </section>
  );
}

function QuoteView({ quote, onApprove }: { quote: ZkapiWithdrawQuote; onApprove: () => void }) {
  const rows = [
    ["Deposit", quote.payoutWei],
    ["Network fee, about", quote.estimatedFeeWei],
    ["Network fee, at most", quote.maxFeeWei],
    ["You receive at least", quote.minReceivedWei],
  ] as const;
  const until = quote.expiresAt ? new Date(quote.expiresAt).toLocaleTimeString(undefined, { timeStyle: "short" }) : null;
  return (
    <section aria-label="Withdrawal quote" className={PANEL}>
      <p className="text-[14.5px]">
        Withdraw the deposit to <strong className="break-all">{quote.destination}</strong>:
      </p>
      <dl className="grid w-full max-w-[420px] grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-[14px]">
        {rows.map(([label, wei]) => {
          const eth = ethText(wei, "wei");
          return eth ? (
            <div key={label} className="contents">
              <dt className="text-ink-2">{label}</dt>
              <dd className="text-right tabular-nums">{eth} ETH</dd>
            </div>
          ) : null;
        })}
      </dl>
      {quote.warnings.map((w) => (
        <p key={w} className="text-[13.5px] text-amber">
          {w}
        </p>
      ))}
      <p className="text-[13.5px] text-ink-2">The fee is an estimate; it never takes more than the maximum.{until ? ` This quote holds until ${until}.` : ""}</p>
      <Button label="Approve and withdraw" size="sm" variant="primary" data-action="zkapi-withdraw-approve" onClick={onApprove} />
    </section>
  );
}

function Progress({ state, text }: { state?: ZkapiWithdrawal | undefined; text: string }) {
  return (
    <section aria-label="Withdrawal progress" className={PANEL} role="status">
      <p className="text-[14.5px]">Withdrawing… this takes a few minutes (it waits for Ethereum to finalize). You can leave this page.</p>
      {text && <p className="text-[13.5px] text-ink-2">{text}</p>}
      {state?.transaction && (
        <a href={`${EXPLORER}/tx/${state.transaction}`} target="_blank" rel="noopener noreferrer" className="text-[13.5px] text-jade hover:underline">
          See it on Etherscan ↗
        </a>
      )}
    </section>
  );
}
