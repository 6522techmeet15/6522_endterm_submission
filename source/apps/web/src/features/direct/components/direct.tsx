import { useRef, useState, type ReactNode, type RefObject } from "react";
import type { CheckOutcome, ProposeOutcome, SwapReviewInfo } from "#packages/core/controller/index.js";
import type { UserSwapForm, UserTransferForm } from "#packages/core/intent/index.js";
import { toErrorInfo } from "#packages/shared/errors/errors.js";
import { Badge } from "@/components/ui/badge";
import { buttonClass } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { Icon } from "@/components/ui/icon";
import { Orb } from "@/components/ui/orb";
import { PillSelect } from "@/components/ui/pill-select";
import { CHECK_TONES, CHECK_WORDS, missingItems, missingSwapItems, readDirectForm, readSwapForm, swapSummary, type DirectMode } from "@/features/direct/lib/direct-form";
import { LimitOrderForm } from "@/features/limit-orders/components/limit-order-form";
import { useWalletInfo } from "@/features/wallet/hooks/use-wallet-info";
import { NETWORK, UNISWAP_CONFIG } from "@/lib/config";
import { cx } from "@/lib/utils";
import { useChanges, useServices } from "@/providers/services-provider";
import { assetOptions, errorId, Field, FIELD_CLASS, invalidProps } from "@/components/ui/field";
import { amountProblem, assetOf } from "@/lib/checks";

type Result =
  | { kind: "check"; out: CheckOutcome; form: UserTransferForm }
  | { kind: "propose"; out: ProposeOutcome; form: UserTransferForm }
  | { kind: "swap-check"; out: CheckOutcome; form: UserSwapForm }
  | { kind: "swap-propose"; out: ProposeOutcome; form: UserSwapForm }
  | { kind: "error"; message: string };

type DirectProps = {
  mode: DirectMode;
  /** A recipient to start with (Pay on a contact). */
  to?: string | undefined;
  /** Called once a proposal waits in the approval window, so the sheet can step aside. */
  onProposed?: () => void;
};

/** Send, swap or place a limit order without the assistant: the same checks, and nothing is sent before the user approves. */
export function DirectView({ mode, to, onProposed }: DirectProps) {
  const { core } = useServices();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const sendForm = useRef<HTMLFormElement>(null);
  const swapForm = useRef<HTMLFormElement>(null);

  const run = async (action: "check" | "propose" | "swap-check" | "swap-propose") => {
    const controller = core.controller;
    const form = (action.startsWith("swap") ? swapForm : sendForm).current;
    if (!controller || !form || busy) return;
    setBusy(true);
    try {
      if (action === "check" || action === "propose") {
        const values = readDirectForm(new FormData(form));
        const out = action === "check" ? await controller.checkTransferFromUser(values) : await controller.proposeTransferFromUser(values);
        setResult({ kind: action, out, form: values } as Result);
        // A created proposal waits in the approval window; clear the form so it is not sent twice.
        if (action === "propose" && out.status === "awaiting_user_approval") {
          form.reset();
          onProposed?.();
        }
      } else {
        const values = readSwapForm(new FormData(form));
        const out = action === "swap-check" ? await controller.checkSwapFromUser(values) : await controller.proposeSwapFromUser(values);
        setResult({ kind: action, out, form: values } as Result);
        // A swap that first needs a Uniswap permission keeps the sheet and its values: the permission card
        // opens over it, and the user presses Review again here once it is confirmed.
        if (action === "swap-propose" && out.status === "awaiting_user_approval" && !(out as Extract<ProposeOutcome, { status: "awaiting_user_approval" }>).review.approval) {
          form.reset();
          onProposed?.();
        }
      }
    } catch (error) {
      setResult({ kind: "error", message: toErrorInfo(error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div id="direct-panel" className="grid content-start gap-5">
      <DirectStatus />
      {mode === "send" ? (
        <SendForm formRef={sendForm} busy={busy} to={to} onRun={(a) => void run(a)} />
      ) : mode === "swap" ? (
        <SwapForm formRef={swapForm} busy={busy} onRun={(a) => void run(a)} />
      ) : (
        <LimitOrderForm hidden={false} />
      )}
      <div id="direct-result" aria-live="polite" className="grid gap-4 empty:hidden">
        {result && <Outcome result={result} />}
      </div>
    </div>
  );
}

/** What stands between the user and a proposal: no wallet, the wrong network, or paused proposals. */
function DirectStatus() {
  const { core } = useServices();
  useChanges(core.changes);
  const state = useWalletInfo();
  if (!core.controller) return <Callout tone="caution" title="Your wallet is needed" body="Install or enable it, then reload this page." />;
  if (state.status === "error") return <Callout tone="negative" title="Could not read the wallet" body={state.message} />;
  if (state.status !== "ready") return null;
  if (!state.address) return <Callout tone="accent" title="Connect your wallet first" body="The checks read your balance and network through your wallet." />;
  if (!state.info.onExpectedNetwork) return <Callout tone="caution" title="Wrong network" body={`Switch your wallet to ${NETWORK.name}, then check again.`} />;
  if (core.controller.proposalPause().paused) {
    return <Callout tone="caution" title="Proposals are paused" body="Several proposals failed their checks in a short time, so new ones are paused. Read the chat, then press Let the assistant propose again there." />;
  }
  return null;
}

type FormProps = { formRef: RefObject<HTMLFormElement | null>; busy: boolean; onRun: (action: "check" | "propose" | "swap-check" | "swap-propose") => void };

const REVIEW = cx(buttonClass("primary", "lg"), "w-full");
function SendForm({ formRef, busy, to, onRun }: FormProps & { to?: string | undefined }) {
  const { contacts } = useServices();
  useChanges(contacts.changes);
  const recipient = useRef<HTMLInputElement>(null);
  const [picked, setPicked] = useState(to ?? "");
  const people = contacts.list().slice(0, 6);
  const pick = (name: string) => {
    if (recipient.current) recipient.current.value = name;
    setPicked(name);
  };
  return (
    <form
      id="direct-form"
      ref={formRef}
      noValidate
      className="grid gap-5"
      onSubmit={(e) => {
        e.preventDefault();
        onRun("check"); // Enter in a field checks; it never creates a proposal
      }}
    >
      <div className="grid gap-3.5">
        <Field id="direct-recipient" label="To">
          <input
            ref={recipient}
            id="direct-recipient"
            name="recipient"
            list="direct-contacts"
            defaultValue={to}
            autoComplete="off"
            spellCheck={false}
            placeholder="A name or a 0x address"
            className={FIELD_CLASS}
            onInput={(e) => setPicked(e.currentTarget.value)}
          />
          <datalist id="direct-contacts">
            {contacts.list().map((c) => (
              <option key={c.address} value={c.name}>
                {c.address}
              </option>
            ))}
          </datalist>
        </Field>
        {people.length > 0 && (
          <div className="flex gap-3.5 overflow-x-auto pb-1 [scrollbar-width:none]" role="group" aria-label="Your people">
            {people.map((c) => (
              <button key={c.address} type="button" aria-pressed={picked === c.name} onClick={() => pick(c.name)} className="group grid min-w-[52px] justify-items-center gap-1.5 text-[13px] text-ink-2 aria-pressed:font-semibold aria-pressed:text-ink">
                <Orb address={c.address} name={c.name} size="lg" className="transition-shadow group-aria-pressed:shadow-[0_0_0_3px_var(--color-sheet),0_0_0_5px_var(--color-ink)]" />
                <span className="max-w-[64px] truncate">{c.name}</span>
              </button>
            ))}
          </div>
        )}
      </div>
      <AmountBox id="direct-amount" placeholder="0.01" asset={(form) => field(form, "asset")}>
        <PillSelect id="direct-asset" name="asset" label="Asset">
          {assetOptions()}
        </PillSelect>
      </AmountBox>
      <button type="button" className={REVIEW} disabled={busy} data-action="direct-propose" onClick={() => onRun("propose")}>
        Review
      </button>
    </form>
  );
}

function SwapForm({ formRef, busy, onRun }: FormProps) {
  const [side, setSide] = useState<"pay" | "receive">("pay");
  if (!UNISWAP_CONFIG) {
    return (
      <div id="direct-swap-form">
        <Callout tone="neutral" title="Swaps are not available on this network" body="No trusted Uniswap deployment is configured for it." />
      </div>
    );
  }
  // Swapping the two assets keeps the amount where it is.
  const flip = () => {
    const form = formRef.current;
    const pay = form?.elements.namedItem("pay") as HTMLSelectElement | null;
    const receive = form?.elements.namedItem("receive") as HTMLSelectElement | null;
    if (!pay || !receive) return;
    [pay.value, receive.value] = [receive.value, pay.value];
  };
  return (
    <form
      id="direct-swap-form"
      ref={formRef}
      noValidate
      className="grid gap-5"
      onSubmit={(e) => {
        e.preventDefault();
        onRun("swap-check");
      }}
    >
      <div className="flex items-end justify-between gap-3">
        <div className="grid gap-1.5">
          <span className="text-[14px] text-ink-3">You pay</span>
          <PillSelect id="direct-pay" name="pay" label="You pay">
            {assetOptions()}
          </PillSelect>
        </div>
        <button type="button" onClick={flip} aria-label="Swap the two assets" title="Swap the two assets" className="mb-0.5 grid size-10 place-items-center rounded-full text-ink-2 hover:bg-well hover:text-ink">
          <Icon name="switch" />
        </button>
        <div className="grid justify-items-end gap-1.5">
          <span className="text-[14px] text-ink-3">You get</span>
          <PillSelect id="direct-receive" name="receive" label="You receive">
            {assetOptions(false)}
          </PillSelect>
        </div>
      </div>
      <AmountBox id="direct-swap-amount" placeholder="0.1" label={side === "pay" ? "Amount you pay" : "Amount you get"} asset={(form) => field(form, field(form, "side") === "receive" ? "receive" : "pay")}>
        <PillSelect id="direct-side" name="side" label="The amount is what" onChange={() => setSide(side === "pay" ? "receive" : "pay")}>
          <option value="pay">I pay</option>
          <option value="receive">I get</option>
        </PillSelect>
      </AmountBox>
      <p className="text-[13.5px] text-ink-3">Uniswap's price, protected by a slippage limit. What you buy comes only to you.</p>
      <button type="button" className={REVIEW} disabled={busy} data-action="direct-swap-propose" onClick={() => onRun("swap-propose")}>
        Review
      </button>
    </form>
  );
}

const field = (form: HTMLFormElement | null, name: string): string => (form?.elements.namedItem(name) as HTMLSelectElement | null)?.value ?? "ETH";

/** The amount in large type with what it is in (a pill), checked when the field is left and again as it is fixed. */
function AmountBox({ id, placeholder, label = "Amount", asset, children }: { id: string; placeholder: string; label?: string; asset: (form: HTMLFormElement | null) => string; children: ReactNode }) {
  const [error, setError] = useState<string | null>(null);
  const check = (input: HTMLInputElement) => {
    const a = assetOf(asset(input.form));
    return input.value.trim() ? amountProblem(input.value, a.decimals, a.symbol) : null;
  };
  return (
    <div className="grid gap-1.5">
      <label htmlFor={id} className="sr-only">
        {label}
      </label>
      <div className={cx("flex items-center gap-2.5 rounded-[20px] bg-well py-2.5 pr-2.5 pl-[18px] focus-within:ring-2", error ? "ring-2 ring-coral" : "focus-within:ring-jade")}>
        <input
          id={id}
          name="amount"
          inputMode="decimal"
          autoComplete="off"
          placeholder={placeholder}
          className="w-full min-w-0 flex-1 bg-transparent font-display text-[34px]/[1.1] font-semibold tracking-[-0.02em] outline-none placeholder:text-ink-3/60"
          onBlur={(e) => setError(check(e.currentTarget))}
          onInput={(e) => error && setError(check(e.currentTarget))}
          {...invalidProps(id, error)}
        />
        {children}
      </div>
      {error && (
        <p id={errorId(id)} className="text-[13.5px] text-coral">
          {error}
        </p>
      )}
    </div>
  );
}

function ChecksList({ checks }: { checks: readonly { readonly id: string; readonly status: string; readonly message: string }[] }) {
  return (
    <ul className="grid gap-1.5">
      {checks
        .filter((c) => c.status !== "skipped")
        .map((c) => (
          <li key={c.id} className="flex items-baseline gap-2 text-[14px] [overflow-wrap:anywhere]">
            <Badge tone={CHECK_TONES[c.status] ?? "neutral"}>{CHECK_WORDS[c.status] ?? c.status}</Badge>
            <span>{c.message}</span>
          </li>
        ))}
    </ul>
  );
}

const SwapDetails = ({ swap }: { swap: SwapReviewInfo }) => <p className="text-[13.5px] text-ink-3">Slippage limit {swap.slippage} · pool fee {swap.poolFee} · what you buy goes only to your own address.</p>;

/** The result of a check (Enter in a field) or of Review, from the controller's own outcome. */
function Outcome({ result: r }: { result: Result }) {
  if (r.kind === "error") return <Callout tone="negative" title="Something went wrong" body={r.message} alert />;
  const missing = (m: readonly string[]) => (r.kind === "check" || r.kind === "propose" ? missingItems(m, r.form) : missingSwapItems(m, r.form as UserSwapForm));
  const swap = r.kind === "swap-check" || r.kind === "swap-propose";
  if (r.out.status === "needs_clarification") return <Callout tone="caution" title="Something is missing" items={missing(r.out.missing)} />;
  if (r.out.status === "invalid") {
    return <Callout tone="negative" title={r.kind === "check" ? "This cannot be checked" : r.kind === "swap-check" ? "This swap cannot be checked" : "No proposal was created"} body={r.out.error.message} alert />;
  }
  if (r.kind === "check" || r.kind === "swap-check") {
    const out = r.out as Extract<CheckOutcome, { status: "passed" | "failed" }>;
    const passed = out.status === "passed";
    const approval = r.kind === "swap-check" ? out.preview.approval : undefined;
    const previewSwap = r.kind === "swap-check" ? out.preview.swap : undefined;
    return (
      <>
        {approval ? (
          <Callout
            tone={passed ? "caution" : "negative"}
            title="Uniswap first needs your permission"
            body={`To swap, the Uniswap router must be allowed to take ${approval.amount} ${approval.token.symbol ?? "tokens"} from you, exactly this swap's amount and never more. Review makes that permission card first; once it is confirmed, press Review again for the swap.${approval.mayLeaveAllowance ? " This swap may use a little less, and the rest (at most the slippage limit) stays allowed afterwards." : ""}`}
          />
        ) : (
          <Callout
            tone={passed ? "positive" : "negative"}
            title={passed ? "All checks passed" : "Some checks failed"}
            body={`${previewSwap ? `${swapSummary(previewSwap)} ` : ""}${passed ? "Nothing has been created yet. Press Review to open it in the approval window." : swap ? "A failed swap cannot be approved." : "Fix the values and check again. A failed transfer cannot be approved."}`}
          />
        )}
        {!approval && previewSwap && <SwapDetails swap={previewSwap} />}
        <ChecksList checks={out.checks} />
      </>
    );
  }
  const out = r.out as Exclude<ProposeOutcome, { status: "needs_clarification" | "invalid" }>;
  if (out.status === "rejected_by_checks") {
    return (
      <>
        <Callout tone="negative" title={`The checks rejected this ${swap ? "swap" : "transfer"}`} body="It was rejected and cannot be approved; Activity lists it." />
        <ChecksList checks={out.review.checks} />
      </>
    );
  }
  if (swap && out.review.approval) {
    return (
      <Callout
        tone="caution"
        title="Step 1 of 2: permission for Uniswap"
        body={`A permission card for ${out.review.approval.amount} ${out.review.approval.token.symbol ?? "tokens"} is in the approval window. Approve it and confirm in your wallet; once it is confirmed, press Review again to create the swap.`}
      />
    );
  }
  return (
    <Callout
      tone="positive"
      title={swap ? "Swap proposal created" : "Proposal created"}
      body={`${swap && out.review.swap ? `${swapSummary(out.review.swap)} ` : ""}Review it in the approval window, press Approve, then confirm in your wallet. Nothing is sent before that.`}
    />
  );
}
