import { useId, useState, type FormEvent, type ReactNode } from "react";
import { formatEther } from "viem";
import { Badge } from "@/components/ui/badge";
import { Button, ConfirmButton, CopyButton } from "@/components/ui/button";
import { Callout, StatusMessage } from "@/components/ui/callout";
import { Disclosure } from "@/components/ui/disclosure";
import { Icon, type IconName } from "@/components/ui/icon";
import { FeatureMark } from "@/features/automations/components/feature-mark";
import { GrantRow, PAST_GRANT } from "@/features/automations/components/grant-row";
import { APP_RPC_IS_DEFAULT_PUBLIC, KEYS_ON_SERVER } from "@/features/transfers/lib/automation";
import { Rows } from "@/components/ui/list-row";
import { GAS_FUND_ETH, gasForPayments, grantStatus, grantsForMissingKey, MAX_GAS_FUND_ETH, parseGasAmount, paymentsCovered, type PermissionsModel, type PermissionsScope } from "@/features/transfers/lib/permissions";
import { shortAddress } from "@/lib/format";
import { cx, type Tone } from "@/lib/utils";

/** The session key every permission pays from and the permissions granted to it, above the form that grants them. */
export function AccountStatus({ permissions }: { permissions: PermissionsModel | null }) {
  if (!permissions) return null;
  return (
    <>
      <KeyCard model={permissions} />
      <GrantsCard model={permissions} />
    </>
  );
}

const SESSION_KEY_INFO = (
  <>
    <p>Your session key enables the automatic payments you authorize in MetaMask, within the limits you set for amounts, recipients and duration.</p>
    <p>It holds only a small amount of ETH for network fees — never your main funds.</p>
    <p>
      Stored locally on this device. <strong className="font-semibold text-ink">Never send funds to this address.</strong>
    </p>
  </>
);

/** What the two key actions do, and who sees the key's payments. */
function ManageKeyInfo() {
  return (
    <>
      <p className="font-semibold text-ink">Return gas funds to my wallet</p>
      <p>Transfers the unused gas funds back to your MetaMask wallet, minus the network fee. Automatic payments will pause until you add gas funds again.</p>
      <p className="mt-1 font-semibold text-ink">Delete this key</p>
      <p>Remove this key if you're done with automatic payments or suspect it may be compromised. Any remaining gas funds are returned to your wallet first.</p>
      <p>
        Once deleted, this key can no longer make payments. However, its on-chain permissions remain active until they expire or you revoke them under <strong className="font-semibold text-ink">Permissions you granted</strong>. Any claim links created with
        this key will stop working. ETHPS will create a new key when needed.
      </p>
      {APP_RPC_IS_DEFAULT_PUBLIC && (
        <>
          <p className="mt-1 font-semibold text-ink">Network privacy</p>
          <p>
            Payments are sent through a public network node, which can see them. You can use your own node in <code className="rounded bg-well px-1">ethps.local.toml</code> or disable public RPC access in your settings.
          </p>
        </>
      )}
    </>
  );
}

/** An ⓘ beside a title; its text shows while the pointer is on it or it has keyboard focus. */
export function InfoTip({ label, wide, children }: { label: string; wide?: boolean; children: ReactNode }) {
  const id = `info${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  return (
    <span className="group/info relative inline-flex">
      <button type="button" aria-label={label} aria-describedby={id} className="grid size-6 place-items-center rounded-full text-ink-3 hover:bg-well hover:text-ink focus-visible:ring-2 focus-visible:ring-jade focus-visible:outline-none">
        <Icon name="info" className="size-4" />
      </button>
      <span
        id={id}
        role="tooltip"
        className={cx(
          wide ? "w-[26rem]" : "w-80",
          "pointer-events-none invisible absolute top-full left-1/2 z-20 mt-2 grid -translate-x-1/2 gap-2 rounded-2xl bg-sheet px-4 py-3 text-[13.5px]/5 font-normal text-ink-2 opacity-0 shadow-[0_8px_28px_rgba(15,29,25,0.14)] transition-opacity duration-150 group-focus-within/info:visible group-focus-within/info:opacity-100 group-hover/info:visible group-hover/info:opacity-100",
        )}
      >
        {children}
      </span>
    </span>
  );
}

function StatusCard({ icon, title, badge, info, children }: { icon: IconName; title: string; badge?: [string, Tone] | null; info?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title} className="grid content-start gap-2">
      <header className="flex items-center gap-2.5">
        <FeatureMark icon={icon} size="sm" />
        <h4 className="font-[550]">{title}</h4>
        {info}
        <span className="flex-1" />
        {badge && <Badge tone={badge[1]}>{badge[0]}</Badge>}
      </header>
      {children}
    </section>
  );
}

/** The last action's result, if it came from this part of the model. */
export function ModelMessage({ model, scope }: { model: PermissionsModel; scope: PermissionsScope }) {
  const m = model.message?.scope === scope ? model.message : null;
  if (model.busy === scope) return <p className="text-[13.5px] text-ink-3">Working… Check MetaMask if a confirmation is requested.</p>;
  return m ? <StatusMessage message={m} /> : null;
}

/** "1 payment", "12 payments", "1,000+ payments" (a cheap test network's fees would give a meaningless huge number). */
function paymentsText(n: number): string {
  if (n >= 1000) return "1,000+ payments";
  return n === 1 ? "1 payment" : `${n} payments`;
}

const SUGGESTED_PAYMENTS = [1, 5, 10] as const;

/**
 * The user picks how much gas money to send to the key: a number of payments (worked out at today's fee)
 * or an amount typed in ETH. It says how many payments that covers before anything is sent.
 */
function GasForm({ model, onDone }: { model: PermissionsModel; onDone: () => void }) {
  const fee = model.feePerPayment;
  const [amount, setAmount] = useState(() => (fee ? formatEther(gasForPayments(fee, 3)) : GAS_FUND_ETH));
  const parsed = parseGasAmount(amount);
  const wei = "wei" in parsed ? parsed.wei : null;
  const after = wei !== null && model.sessionBalance !== null ? model.sessionBalance + wei : null;
  const adds = wei !== null ? paymentsCovered(wei, fee) : null;
  const total = paymentsCovered(after, fee);
  const send = (e: FormEvent) => {
    e.preventDefault();
    if (wei === null) return;
    onDone();
    void model.run("key", () => model.fund(amount));
  };
  return (
    <form noValidate className="grid gap-2.5 rounded-2xl bg-well/60 p-3.5" onSubmit={send} onKeyDown={(e) => e.key === "Escape" && onDone()}>
      {fee !== null && (
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Enough for">
          <span className="text-[13.5px] text-ink-3">Enough for</span>
          {SUGGESTED_PAYMENTS.map((n) => {
            const v = formatEther(gasForPayments(fee, n));
            return (
              <button
                key={n}
                type="button"
                aria-pressed={amount === v}
                onClick={() => setAmount(v)}
                className={cx("inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-[13.5px]", amount === v ? "bg-jade-soft text-jade" : "bg-well text-ink-2 hover:text-ink")}
              >
                {n === 1 ? "1 payment" : `${n} payments`}
                <span className="text-ink-3">{v} ETH</span>
              </button>
            );
          })}
        </div>
      )}
      <label className="flex h-9 w-44 items-center gap-1.5 rounded-full bg-well px-4 focus-within:ring-2 focus-within:ring-jade">
        <input
          aria-label="Gas money to add, in ETH"
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          aria-invalid={wei === null}
          aria-describedby="gas-amount-note"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          className="min-w-0 flex-1 bg-transparent text-[14px] outline-none"
        />
        <span className="text-[14px] text-ink-3">ETH</span>
      </label>
      <p id="gas-amount-note" className={cx("text-[13.5px]", wei === null || total === 0 ? "text-amber" : "text-ink-3")}>
        {"problem" in parsed
          ? parsed.problem
          : total === 0
            ? `Still not enough for one automatic payment: each needs ${formatEther(fee ?? 0n)} ETH at today's fees.`
            : adds !== null && total !== null
              ? `Adds about ${paymentsText(adds)}, so the key covers about ${paymentsText(total)}. Fees change, so this is a guide.`
              : `At most ${MAX_GAS_FUND_ETH} ETH at a time.`}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" label={wei !== null ? `Send ${formatEther(wei)} ETH to the key` : "Send to the key"} size="sm" variant="primary" icon="fuel" disabled={wei === null || model.busy !== null} />
        <Button label="Cancel" size="sm" variant="ghost" onClick={onDone} />
      </div>
    </form>
  );
}

function KeyCard({ model }: { model: PermissionsModel }) {
  const busy = model.busy !== null;
  const { session, sessionBalance: balance } = model;
  // No gas money before the account can use permissions (plain: upgrade first; another delegate or a contract: never),
  // so the button to send it shows only once the account is (or may be) MetaMask's smart account.
  const kind = model.accountKind;
  const notSmart = kind !== "smart" && kind !== "unknown";
  // How many automatic payments the gas money pays for, by the same budget the payment check uses.
  const covered = model.paymentsCovered;
  const funded = balance !== null && balance > 0n;
  const enough = covered !== null ? covered > 0 : funded;
  // The balance line says how many payments it covers, so the badge only names what stops the key from paying.
  const badge: [string, Tone] | null = !session
    ? ["Not made yet", "neutral"]
    : notSmart
      ? [kind === "plain" ? "Upgrade first" : "Cannot be used", "caution"]
      : balance === 0n
        ? ["No gas money", "caution"]
        : covered === 0
          ? ["Not enough gas money", "caution"]
          : null;
  const [adding, setAdding] = useState(false);
  return (
    <StatusCard icon="key" title="Session key" badge={badge} info={<InfoTip label="What is a session key?">{SESSION_KEY_INFO}</InfoTip>}>
      {session ? (
        <>
          {!notSmart && (
            <p className="text-[14px] text-ink-2">
              Gas money <span className={cx("font-medium", balance !== null && !enough ? "text-amber" : "text-ink")}>{balance === null ? "?" : `${formatEther(balance)} ETH`}</span>
              {covered !== null && covered > 0 && <span className="text-ink-3"> · covers about {paymentsText(covered)}</span>}
              {funded && covered === 0 && <span className="text-amber"> · not enough for one payment, so payments wait for you</span>}
            </p>
          )}
          <p className="flex flex-wrap items-center gap-x-1.5 text-[13.5px] text-ink-3">
            Key address <span className="text-ink-2">{shortAddress(session.address)}</span>
            <CopyButton value={session.address} label="Copy key address" size="sm" iconOnly />
          </p>
          {adding && !notSmart ? (
            <GasForm model={model} onDone={() => setAdding(false)} />
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              {!notSmart && <Button label={funded ? "Add more gas money" : "Add gas money"} size="sm" variant={enough ? "secondary" : "primary"} icon="fuel" disabled={busy} onClick={() => setAdding(true)} />}
              <Button label="Refresh balance" icon="refresh" size="sm" variant="ghost" disabled={busy} onClick={() => void model.refreshBalance()} />
            </div>
          )}
          {kind === "plain" && <p className="text-[13.5px] text-amber">Upgrade your account to MetaMask's smart account first (your account at the top right). The key's gas money is only used after that.</p>}
          {notSmart && kind !== "plain" && (
            <p className="text-[13.5px] text-amber">This account cannot use MetaMask permissions: it already uses another smart-account contract, or is a contract. Connect another MetaMask account to set up automatic payments.</p>
          )}
          <Disclosure
            summary="Return gas funds or remove your key"
            aside={
              <InfoTip label="About returning gas funds and deleting the key" wide>
                <ManageKeyInfo />
              </InfoTip>
            }
          >
            <div className="flex flex-wrap gap-2">
              <Button label="Return gas funds to my wallet" size="sm" variant="secondary" disabled={busy || !balance} onClick={() => void model.run("key", () => model.returnGas())} />
              <ConfirmButton
                label="Delete this key"
                question={`${funded ? "Its gas funds are returned to your wallet first. " : ""}Permissions and claim links that use this key stop working.`}
                disabled={busy}
                onConfirm={() => void model.run("key", () => model.deleteKey())}
              />
            </div>
          </Disclosure>
        </>
      ) : (
        <Button label="Create session key" size="sm" variant="primary" className="justify-self-start" disabled={busy || !model.account} onClick={() => void model.run("key", () => model.createKey())} />
      )}
      <ModelMessage model={model} scope="key" />
    </StatusCard>
  );
}

/** The permissions this account granted, saved on the chat server, so they show again after a reload. */
function GrantsCard({ model }: { model: PermissionsModel }) {
  const [now] = useState(() => Math.floor(Date.now() / 1000));
  const grants = model.mine();
  const key = model.session?.address ?? null;
  const past = grants.filter((g) => PAST_GRANT.has(grantStatus(g, model.chainState.get(g.grant.delegationHash), key, now).label));
  const live = grants.filter((g) => !past.includes(g));
  const missing = grantsForMissingKey(live, model.chainState, key, now);
  const row = (g: (typeof grants)[number]) => <GrantRow key={g.grant.delegationHash} stored={g} model={model} />;
  return (
    <StatusCard icon="shield" title="Permissions you granted">
      {live.length === 0 && <p className="text-[13.5px] text-ink-3">None yet. The one you ask MetaMask for below shows here, and you can revoke it here at any time.</p>}
      {missing.length > 0 && (
        <Callout
          tone="caution"
          title={`${KEYS_ON_SERVER ? "ETHPS on this computer does" : "This browser does"} not have the key for ${missing.length === 1 ? "one permission" : `${missing.length} permissions`}`}
          body={
            KEYS_ON_SERVER
              ? "It was granted to a session key ETHPS here no longer has: the key was deleted or replaced, or it was granted with ETHPS on another computer, which can still use it. Your wallet's money is safe, since nobody here can use it. If you no longer use that key, revoke it, then ask MetaMask for a new permission below for this computer's key. Revoking also ends claim links already sent under it. Gas money left on the old key cannot be returned."
              : "It was granted to a session key this browser no longer has: its site data was cleared, the key was deleted, or it was granted in another browser, which can still use it. Your wallet's money is safe, since nobody here can use it. If you no longer use that key, revoke it, then ask MetaMask for a new permission below for this browser's key. Revoking also ends claim links already sent under it. Gas money left on the old key cannot be returned."
          }
        />
      )}
      {live.length > 0 && <Rows>{live.map(row)}</Rows>}
      {past.length > 0 && (
        <Disclosure summary={`Ended or revoked (${past.length})`}>
          <Rows>{past.map(row)}</Rows>
        </Disclosure>
      )}
      <ModelMessage model={model} scope="grants" />
    </StatusCard>
  );
}
