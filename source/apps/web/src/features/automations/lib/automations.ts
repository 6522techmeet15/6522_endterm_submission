import { formatUnits } from "viem";
import type { SessionKeyStore } from "#packages/adapters/wallets/session/session-key.js";
import {
  toGrantRequest,
  type AutomationStore,
  type PermissionsListResult,
  type ScheduleView,
  type WalletAutomations,
  type WalletRequestView,
} from "#packages/core/automations/index.js";
import type { Grant, GrantRequest } from "#packages/core/permissions/index.js";
import type { Address, Hex } from "#packages/core/wallet/index.js";
import { toErrorInfo } from "#packages/shared/errors/errors.js";
import type { ChatModel } from "@/features/chat/lib/chat-model";
import type { KeyValueStorage } from "@/lib/utils";
import { APP_RPC_URL, loadStoredGrants, saveStoredGrants } from "@/features/transfers/lib/automation";
import type { Approvals } from "@/features/transfers/lib/approvals";
import {
  appClient,
  CANCEL_GAS_BUDGET,
  cancelMessage,
  disableWithKey,
  keyGasMessage,
  payErrorMessage,
  paymentFeeWei,
  redeemWithKey,
  streamSpent,
  type PayMessage,
} from "@/features/automations/lib/permission-pay";
import { APP_KEY_MISSING_MESSAGE, APP_KEY_UNREADABLE, canCancelTicket, canPayNow, KEY_BALANCE_UNREACHABLE, payScheduleNow } from "@/features/automations/lib/schedules";
import { NETWORK } from "@/lib/config";
import { createChanges } from "@/lib/utils";
import type { Services } from "@/providers/services";

const REQUESTS_KEY = "ethps.automations.requests.v1";
const POLL_MS = 3_000;
const POLL_TRIES = 60;
export const FUND_HINT = "Send it a little ETH in Settings, Automatic payments, then try again.";
const NO_APP_CONNECTION = "This network has no connection the app can pay from, so Pay now is not available here. Nothing was sent.";
const APP_KEY_BLOCKED =
  "This browser would not let the page store or read the app's own key, so nothing was prepared. Allow site data for this page (or remove the key in Settings, Automatic payments), then reload.";

/** Saved requests are public data (terms and MetaMask's answers), never a key. */
export function automationStore(storage: KeyValueStorage | null): AutomationStore {
  return {
    load: () => storage?.getItem(REQUESTS_KEY) ?? null,
    save: (json) => storage?.setItem(REQUESTS_KEY, json),
  };
}

/** The app's own key for an account: the stored one, or a new one only when there is none. One at a time, so two clicks never make two. */
export function appKeys(keys: Pick<SessionKeyStore, "load" | "create">) {
  let queue: Promise<unknown> = Promise.resolve();
  const run = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work);
    queue = next.catch(() => undefined);
    return next;
  };
  return {
    load: (account: Address, chainId: number) => keys.load(account, chainId),
    create: (account: Address, chainId: number) => run(async () => (await keys.load(account, chainId)) ?? (await keys.create(account, chainId))),
    address: (account: Address, chainId: number) =>
      run(async () => {
        try {
          return ((await keys.load(account, chainId)) ?? (await keys.create(account, chainId))).address;
        } catch {
          // error-message-ok: caught by the automations service, which shows it on the card
          throw new Error(APP_KEY_BLOCKED);
        }
      }),
  };
}

/** The spend limits saved here for this account (the M3 grants): scheduled ETH payments inside one become tickets. */
export function savedBudgets(storage: KeyValueStorage | null, account: Address, chainId: number): Grant[] {
  return loadStoredGrants(storage, chainId)
    .map((g) => g.grant)
    .filter((g) => g.account.toLowerCase() === account.toLowerCase());
}

/** A spend limit MetaMask granted that passed verifyGrant joins the automatic-payment permissions. */
export function saveAgentGrant(storage: KeyValueStorage | null, saved: { grant: Grant; request: GrantRequest; notes: readonly string[] }): void {
  const stored = loadStoredGrants(storage, NETWORK.chainId);
  if (stored.some((g) => g.grant.delegationHash.toLowerCase() === saved.grant.delegationHash.toLowerCase())) return;
  // error-message-ok: caught by the automations service, which shows its own message on the card
  if (!saveStoredGrants(storage, NETWORK.chainId, [{ ...saved, createdAt: Date.now() }, ...stored])) throw new Error("not saved");
}

export const isOpen = (v: WalletRequestView) => v.state === "waiting_for_user" || v.state === "in_wallet";

/** The key the smart-account upgrade runs under (`busy`, `errors`): it starts from a button, before its request exists. */
export const UPGRADE = "smart_account_upgrade";
const isUpgrade = (v: WalletRequestView) => v.feature === "smart_account_upgrade";
const UPGRADE_FAILED = "The upgrade did not go through, so your account is unchanged. Press Upgrade to smart account to try again.";
const UPGRADE_NOT_SEEN =
  "MetaMask says the upgrade went through, but your account does not read as a MetaMask smart account yet. Wait a minute; if it still does not, press Upgrade to smart account again.";
/** How long a finished upgrade is looked for on the network: POLL_MS apart. */
const VERIFY_TRIES = 20;

/** A batch MetaMask sent whose outcome is not known yet. */
export const awaitsNetwork = (v: WalletRequestView) => v.state === "in_wallet" && v.request.method === "wallet_sendCalls" && typeof v.result?.batchId === "string";

/** The page's side of the MetaMask automations: every method here starts from the user's own click. */
export class Automations {
  readonly changes = createChanges();
  /** The request or permission MetaMask (or a payment) is working on; nothing else can start meanwhile. */
  busy: string | null = null;
  readonly errors = new Map<string, string>();
  schedules = { loading: false, list: null as PermissionsListResult | null, error: null as string | null, notes: new Map<string, PayMessage>() };
  #s: Services;
  #chat: ChatModel;
  #approvals: Approvals;
  #ticks = new Map<string, Set<string>>();
  #attached: WalletAutomations | null = null;
  #polling = new Set<string>();
  /** Permission id (lower case) to the revoke request sent for it. */
  #revokes = new Map<string, string>();
  /** MetaMask said the upgrade went through; the account's code is read until it shows MetaMask's smart account. */
  #verifying = false;

  constructor(services: Services, chat: ChatModel, approvals: Approvals) {
    this.#s = services;
    this.#chat = chat;
    this.#approvals = approvals;
    const notify = () => this.changes.notify();
    chat.changes.subscribe(notify);
    approvals.changes.subscribe(notify);
    services.wallet.changes.subscribe(() => void this.refreshSchedules());
    services.core.changes.subscribe(() => {
      const service = this.service;
      if (!service || service === this.#attached) return;
      this.#attached = service;
      service.subscribe(notify);
      for (const r of service.requests()) if (awaitsNetwork(r)) void this.#poll(r.requestId);
      notify();
    });
  }

  get service(): WalletAutomations | null {
    return this.#s.core.automations;
  }

  /** A reply still running, a transfer being sent or another MetaMask screen: no Open MetaMask yet. */
  get locked(): boolean {
    return this.#chat.turnInProgress || this.#approvals.busy !== null || this.busy !== null;
  }

  ticked(id: string): ReadonlySet<string> {
    return this.#ticks.get(id) ?? new Set();
  }

  tick(id: string, field: string, on: boolean): void {
    const set = new Set(this.ticked(id));
    if (on) set.add(field);
    else set.delete(field);
    this.#ticks.set(id, set);
    this.changes.notify();
  }

  open(id: string): Promise<void> {
    return this.#run(id, async (service) => this.#sent(await service.confirm(id, [...this.ticked(id)])));
  }

  /**
   * The smart-account upgrade, from the user's click: MetaMask has its screen open, or MetaMask sent it and the
   * network has not confirmed it yet, or it is confirmed and the account is being read to see it changed. Every button
   * that upgrades stays off meanwhile, so there is never a second one.
   */
  get upgrading(): "in_wallet" | "confirming" | null {
    if (this.busy === UPGRADE) return "in_wallet";
    if (this.#verifying) return "confirming";
    return this.service?.requests().some((r) => isUpgrade(r) && r.state === "in_wallet") ? "confirming" : null;
  }

  /**
   * Upgrade to MetaMask's smart account in one click: MetaMask's own screen opens at once (WalletAutomations.upgradeNow),
   * with no card to press first. However it ends without an upgrade (rejected, failed, refused), the account is read
   * again, so the buttons show what it really is.
   */
  async upgrade(): Promise<void> {
    if (this.upgrading) return;
    await this.#run(UPGRADE, async (service) => this.#sent(await service.upgradeNow()));
    if (!this.upgrading) this.#s.wallet.changes.notify();
  }

  /** After MetaMask answered: follow a batch to the network, and read again what the answer changed. */
  #sent(view: WalletRequestView): void {
    if (awaitsNetwork(view)) void this.#poll(view.requestId);
    this.#settled(view);
    if (view.request.method === "wallet_requestExecutionPermissions" || view.request.method === "app_key_ticket") void this.refreshSchedules();
  }

  /** An upgrade that ended: done is checked on the account itself; rejected or failed says why, and the button works again. */
  #settled(view: WalletRequestView | null): void {
    if (!view || !isUpgrade(view)) return;
    if (view.state === "done") void this.#verifyUpgrade();
    if (view.state === "rejected" || view.state === "failed") {
      this.errors.set(UPGRADE, view.result?.error?.message ?? UPGRADE_FAILED);
      this.#s.wallet.changes.notify();
      this.changes.notify();
    }
  }

  /**
   * MetaMask says the upgrade went through: the account's code is read until it is MetaMask's smart account, so Open
   * MetaMask turns on only for an account that really is one. Then every screen reads the wallet again.
   */
  async #verifyUpgrade(): Promise<void> {
    if (this.#verifying) return;
    this.#verifying = true;
    this.changes.notify();
    try {
      for (let i = 0; i < VERIFY_TRIES; i++) {
        const status = await this.service?.userPort().smartAccountStatus().catch(() => null);
        if (status?.accountKind === "metamask_smart_account") return;
        await new Promise((r) => setTimeout(r, POLL_MS));
      }
      this.errors.set(UPGRADE, UPGRADE_NOT_SEEN);
    } finally {
      this.#verifying = false;
      this.#s.wallet.changes.notify();
      this.changes.notify();
    }
  }

  dismiss(id: string): void {
    void this.#run(id, async (service) => void service.dismiss(id));
  }

  check(id: string): Promise<void> {
    return this.#run(id, async (service) => this.#settled(await service.refresh(id)));
  }

  async refreshSchedules(): Promise<void> {
    const service = this.service;
    if (!service || this.schedules.loading) return;
    this.schedules = { ...this.schedules, loading: true };
    this.changes.notify();
    try {
      this.schedules = { ...this.schedules, list: await service.schedules(), error: null };
    } catch (error) {
      this.schedules = { ...this.schedules, error: toErrorInfo(error).message };
    } finally {
      this.schedules = { ...this.schedules, loading: false };
      this.changes.notify();
    }
  }

  revoke(permissionId: Hex): Promise<void> {
    return this.#schedule(permissionId, async (service) => {
      const view = await service.revokeNow(permissionId);
      this.#revokes.set(permissionId.toLowerCase(), view.requestId);
      if (awaitsNetwork(view)) void this.#poll(view.requestId);
      return view.state === "done" || awaitsNetwork(view)
        ? { tone: awaitsNetwork(view) ? "caution" : "positive", text: awaitsNetwork(view) ? "Your wallet sent the revoke. The permission stops once the network confirms it." : "Revoked. This permission can no longer pay." }
        : { tone: "negative", text: view.result?.error?.message ?? "The revoke did not go through. Check your wallet's activity list, then press Revoke again." };
    });
  }

  /** A revoke for this permission is with MetaMask, on its way to the network, or confirmed: no second one. */
  revoking(permissionId: Hex): boolean {
    const id = this.#revokes.get(permissionId.toLowerCase());
    const state = id ? this.service?.requests().find((r) => r.requestId === id)?.state : undefined;
    return state === "in_wallet" || state === "done";
  }

  /** The user copied a ticket's claim link: cancelling it then needs the network. */
  shared(permissionId: Hex): void {
    this.service?.markShared(permissionId);
  }

  /**
   * Cancel a ticket inside the spend limit, with no MetaMask screen. Never shared: the app deletes it. Shared:
   * the app's own key turns it off on the network and pays the small fee.
   */
  cancelTicket(s: ScheduleView): Promise<void> {
    return this.#schedule(s.permissionId, async (service) => {
      if (!canCancelTicket(s)) return { tone: "negative", text: "This payment can no longer be cancelled: it was paid, has ended or was already cancelled." };
      const step = service.cancelTicket(s.permissionId);
      if ("deleted" in step) return { tone: "positive", text: "Cancelled. Its claim link was never copied, so the app deleted it and nothing can pay it." };
      const auto = this.#s.automation;
      const account = this.schedules.list?.account ?? null;
      if (!auto || !APP_RPC_URL || !account) return { tone: "negative", text: NO_APP_CONNECTION };
      let key: Awaited<ReturnType<typeof auto.keys.load>>;
      try {
        key = await auto.keys.load(account, NETWORK.chainId);
      } catch {
        return { tone: "negative", text: APP_KEY_UNREADABLE };
      }
      if (!key || key.address.toLowerCase() !== step.onChain.delegator.toLowerCase()) return { tone: "negative", text: APP_KEY_MISSING_MESSAGE };
      try {
        const [balance, gasPrice] = await Promise.all([auto.redeemer.balance(key.address), auto.redeemer.gasPrice()]);
        if (balance < paymentFeeWei(gasPrice, CANCEL_GAS_BUDGET)) return { tone: "negative", text: keyGasMessage(balance, gasPrice, FUND_HINT, CANCEL_GAS_BUDGET) };
      } catch {
        return { tone: "negative", text: KEY_BALANCE_UNREACHABLE };
      }
      try {
        const outcome = await disableWithKey({ rpcUrl: APP_RPC_URL, chainId: NETWORK.chainId, signer: key.signer, delegationManager: s.permission.delegationManager, delegation: step.onChain });
        if (outcome.status === "confirmed") service.ticketCancelled(s.permissionId, outcome.hash);
        return cancelMessage(outcome);
      } catch (err) {
        return { tone: "negative", text: payErrorMessage(err) };
      }
    });
  }

  /** Pay now: one payment with the app's own key, after the same checks a transfer gets. */
  payNow(s: ScheduleView): Promise<void> {
    return this.#schedule(s.permissionId, async (service) => {
      const auto = this.#s.automation;
      const controller = this.#s.core.controller;
      const account = this.schedules.list?.account ?? null;
      if (!auto || !APP_RPC_URL || !controller || !account) return { tone: "negative", text: NO_APP_CONNECTION };
      const p = s.permission;
      if (canPayNow(s) && p.asset.kind !== "unknown" && p.amount !== null) {
        const check = await controller
          .automationGuard()
          .checkPayment(
            { recipient: p.payees[0] as string, amount: formatUnits(p.amount, p.asset.decimals), ...(p.asset.kind === "erc20" ? { token: p.asset.symbol } : {}) },
            { from: "user", purpose: "check", later: false },
          );
        if (check.kind !== "ok") return { tone: "negative", text: check.kind === "refused" ? check.error.message : "This payment needs a recipient the app can check. Nothing was sent." };
      }
      const message = await payScheduleNow(s, {
        account,
        chainId: NETWORK.chainId,
        framework: auto.framework,
        keys: auto.keys,
        redeemer: auto.redeemer,
        redeemRaw: (r) => redeemWithKey({ rpcUrl: APP_RPC_URL, chainId: NETWORK.chainId, ...r }),
        grantRequestOf: (id) => grantRequestFor(service, id, account),
        streamSpent: (terms, x) => streamSpent(appClient(APP_RPC_URL, NETWORK.chainId), terms, x.permission.delegationManager, x.permissionId),
        nowSeconds: () => Math.floor(Date.now() / 1000),
        fundHint: FUND_HINT,
      });
      return message;
    });
  }

  async #schedule(permissionId: Hex, work: (service: WalletAutomations) => Promise<PayMessage>): Promise<void> {
    const service = this.service;
    if (!service || this.locked) return;
    this.busy = permissionId;
    this.changes.notify();
    let note: PayMessage;
    try {
      note = await work(service);
    } catch (error) {
      note = { tone: "negative", text: toErrorInfo(error).message };
    }
    this.schedules.notes.set(permissionId.toLowerCase(), note);
    this.busy = null;
    this.changes.notify();
    void this.refreshSchedules();
  }

  async #run(id: string, work: (service: WalletAutomations) => Promise<void>): Promise<void> {
    const service = this.service;
    if (!service || this.locked) return;
    this.busy = id;
    this.errors.delete(id);
    this.changes.notify();
    try {
      await work(service);
    } catch (error) {
      this.errors.set(id, toErrorInfo(error).message);
    } finally {
      this.busy = null;
      this.changes.notify();
    }
  }

  async #poll(id: string): Promise<void> {
    if (this.#polling.has(id)) return;
    this.#polling.add(id);
    try {
      for (let i = 0; i < POLL_TRIES; i++) {
        await new Promise((r) => setTimeout(r, POLL_MS));
        const view = await this.service?.refresh(id).catch(() => null);
        if (!view || !awaitsNetwork(view)) {
          this.#settled(view ?? null);
          break;
        }
      }
    } finally {
      this.#polling.delete(id);
      void this.refreshSchedules();
    }
  }
}

/** What the app asked MetaMask for, when this app requested this periodic permission (for verifyGrant). */
function grantRequestFor(service: WalletAutomations, permissionId: Hex, account: Address): GrantRequest | undefined {
  const id = permissionId.toLowerCase();
  const view = service.requests().find((r) => r.result?.permission?.permissionId.toLowerCase() === id);
  if (!view || view.request.method !== "wallet_requestExecutionPermissions" || view.request.permission.kind !== "periodic") return undefined;
  try {
    return toGrantRequest(view.request.permission, account);
  } catch {
    return undefined;
  }
}
