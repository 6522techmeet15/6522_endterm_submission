/**
 * The Wallet page's automatic-payments setup: the session key, asking MetaMask for a permission
 * (ERC-7715) and the permissions granted so far. Trusted page code only; nothing here is reachable
 * from the model's tools. The session key is encrypted in this browser and never shown; permissions
 * (public data) are kept in the chat server's general.db, and the executor re-checks each one before it pays.
 */
import { formatEther, formatUnits, parseEther, parseUnits } from "viem";
import { validateGrantRequest, verifyGrant, type Grant, type GrantAsset, type GrantRequest } from "#packages/core/permissions/index.js";
import type { Address, Hex } from "#packages/core/wallet/index.js";
import { checkSupport, decodeContext, getSupportedPermissions, requestPermission, type Eip1193Like } from "#packages/adapters/wallets/metamask/advanced-permissions.js";
import { REDEMPTION_GAS_BUDGET } from "#packages/adapters/wallets/session/automatic-executor.js";
import { disableDelegationCalldata, type DelegationRedeemer, type GrantChainState } from "#packages/adapters/wallets/session/delegation-redeemer.js";
import type { SessionKey, SessionKeyStore } from "#packages/adapters/wallets/session/session-key.js";
import { delegationDesignator, type DelegationFrameworkConfig } from "#packages/shared/config/delegation.js";
import { AUTOMATIC_TOKENS, NETWORK, TOKENS } from "../../../lib/config.js";
import type { TokenListEntry } from "#packages/shared/config/token-list.js";
import { createChanges } from "../../../lib/utils.js";
import type { KeyValueStorage } from "../../../lib/utils.js";
import { loadStoredGrants, saveStoredGrants, type StoredGrant } from "./automation.js";

/** The gas money offered when the network fee cannot be read to suggest an amount. */
export const GAS_FUND_ETH = "0.005";
/** The most gas money sent to the key in one go: a mistyped amount must not empty the wallet into it. */
export const MAX_GAS_FUND_ETH = "0.05";

/** The user's typed gas money amount in wei, or what is wrong with it (nothing is sent then). */
export function parseGasAmount(text: string): { wei: bigint } | { problem: string } {
  const t = text.trim();
  if (!/^\d*\.?\d+$|^\d+\.$/.test(t)) return { problem: "Type the amount in ETH as a number, like 0.002." };
  let wei: bigint;
  try {
    wei = parseEther(t);
  } catch {
    return { problem: "Type the amount in ETH as a number, like 0.002." };
  }
  if (wei <= 0n) return { problem: "The amount must be more than 0." };
  if (wei > parseEther(MAX_GAS_FUND_ETH)) return { problem: `At most ${MAX_GAS_FUND_ETH} ETH at a time. The key only needs enough for the next few payments.` };
  return { wei };
}

/** Gas money for `count` automatic payments at `fee` each, rounded up to two significant digits (0.00213… → 0.0022). */
export function gasForPayments(fee: bigint, count: number): bigint {
  const raw = fee * BigInt(count);
  if (raw <= 0n) return 0n;
  let step = 1n;
  while (raw / step >= 100n) step *= 10n;
  return ((raw + step - 1n) / step) * step;
}
const JUSTIFICATION = "ETHPS: automatic payments to your contacts within this limit";

/* ------------------------------------------------------------------ pure helpers */

export function amountText(asset: GrantAsset, raw: bigint): string {
  if (asset.kind === "native") return `${formatEther(raw)} ETH`;
  const t = TOKENS.find((x) => x.address.toLowerCase() === asset.token.toLowerCase());
  return t ? `${formatUnits(raw, t.decimals)} ${t.symbol}` : `${raw} units`;
}

export function parseAmount(asset: GrantAsset, text: string): bigint {
  if (asset.kind === "native") return parseEther(text.trim());
  const t = TOKENS.find((x) => x.address.toLowerCase() === asset.token.toLowerCase());
  if (!t) throw new Error(`This token is not in the app's list. Pick ${["ETH", ...AUTOMATIC_TOKENS.map((x) => x.symbol)].join(" or ")} instead.`);
  return parseUnits(text.trim(), t.decimals);
}

/** Whole automatic payments a balance pays for at `fee` each; null when either is unknown or the fee is 0. */
export function paymentsCovered(balance: bigint | null, fee: bigint | null): number | null {
  if (balance === null || fee === null || fee <= 0n) return null;
  return Number(balance / fee);
}

export function periodName(seconds: number): string {
  return seconds === 86400 ? "day" : seconds === 604800 ? "week" : `${seconds} s`;
}

export type AccountKind = "unknown" | "plain" | "smart" | "other-delegate" | "contract";

/** What the user's account code says about Advanced Permissions. */
export function accountKind(code: Hex | null, fw: DelegationFrameworkConfig): AccountKind {
  if (code === null) return "unknown";
  if (code === "0x") return "plain";
  if (code.toLowerCase() === delegationDesignator(fw.statelessDelegator)) return "smart";
  return code.toLowerCase().startsWith("0xef0100") ? "other-delegate" : "contract";
}

/** A wallet or RPC error as one readable line (control characters removed, length capped). */
export function errorText(err: unknown): string {
  const e = err as { code?: number; message?: string; shortMessage?: string };
  const message = (e?.shortMessage ?? e?.message ?? String(err)).replace(/\p{Cc}/gu, " ").slice(0, 300);
  if (e?.code === 4001) return "You declined in MetaMask.";
  return e?.code !== undefined ? `[${e.code}] ${message}` : message;
}

export type GrantStatus = { label: string; tone: "positive" | "caution" | "negative" | "neutral" };

export function grantStatus(stored: StoredGrant, chain: GrantChainState | string | undefined, sessionAddress: string | null, nowS: number): GrantStatus {
  const { grant } = stored;
  if (nowS >= grant.expiry) return { label: "Ended", tone: "neutral" };
  if (chain === undefined) return { label: "Checking…", tone: "neutral" };
  if (typeof chain === "string") return { label: "Could not check", tone: "caution" };
  if (chain.revoked) return { label: "Revoked", tone: "neutral" };
  // Granted before every limit had to name its recipients: never used, but it still lets the key pay anyone.
  if (grant.payees.length === 0) return { label: "Any recipient: not used, revoke it", tone: "negative" };
  if (chain.paused || chain.codeMismatches.length > 0) return { label: "Unsafe: not used", tone: "negative" };
  if (!chain.accountUpgraded) return { label: "Account not upgraded", tone: "caution" };
  if (sessionAddress?.toLowerCase() !== grant.sessionAccount.toLowerCase()) return { label: "Other key", tone: "caution" };
  return { label: "Active", tone: "positive" };
}

/**
 * Live permissions granted to a session key this app does not have (in the chat server, or in this browser when
 * keys are kept there): the key was deleted or replaced, the browser's site data was cleared, or they were granted
 * with another copy of the app. Nobody here can use them; the user may want to revoke them.
 */
export function grantsForMissingKey(grants: readonly StoredGrant[], chain: ReadonlyMap<string, GrantChainState | string>, sessionAddress: string | null, nowS: number): StoredGrant[] {
  return grants.filter((g) => grantStatus(g, chain.get(g.grant.delegationHash), sessionAddress, nowS).label === "Other key");
}

/* ------------------------------------------------------------------ model */

export interface PermissionForm {
  /** "ETH", or the symbol of one of the network's automatic-payment tokens (networks.json automaticPaymentTokens). */
  asset: string;
  amount: string;
  periodSeconds: number;
  days: string;
  /** Contacts' addresses, as they were when the form was sent. Empty is refused. */
  payees: readonly Address[];
}

export type PermissionsScope = "key" | "request" | "grants";

type Deps = {
  provider: Eip1193Like;
  redeemer: DelegationRedeemer;
  keys: SessionKeyStore;
  framework: DelegationFrameworkConfig;
  storage: KeyValueStorage | null;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** State and actions behind automatic payments (session key and permissions), for one connected account. */
export class PermissionsModel {
  readonly changes = createChanges();
  account: Address | null = null;
  accountCode: Hex | null = null;
  session: SessionKey | null = null;
  sessionBalance: bigint | null = null;
  /**
   * The gas money one automatic payment must find on the key at today's gas price, or null when the price
   * could not be read. The same budget the payment check uses (automatic-executor estimatedFee): with less,
   * an automatic payment waits for the user instead.
   */
  feePerPayment: bigint | null = null;
  grants: StoredGrant[] = [];
  chainState = new Map<string, GrantChainState | string>();
  /** The section whose action is running now, or null. */
  busy: PermissionsScope | null = null;
  /** The last action's result, shown in the section (`scope`) it came from. */
  message: { scope: PermissionsScope; tone: "ok" | "error"; text: string } | null = null;
  #d: Deps;

  constructor(deps: Deps) {
    this.#d = deps;
    this.grants = loadStoredGrants(deps.storage, NETWORK.chainId);
  }

  /** The ERC-20 tokens this network allows for automatic payments (networks.json automaticPaymentTokens). */
  /** The account as last read: "smart" once it is MetaMask's smart account (what the key's gas waits for). */
  get accountKind(): AccountKind {
    return accountKind(this.accountCode, this.#d.framework);
  }

  get tokens(): readonly TokenListEntry[] {
    return AUTOMATIC_TOKENS;
  }

  /** Reads everything for this account; call again when the account changes. */
  async load(account: Address | null): Promise<void> {
    this.account = account;
    this.session = null;
    this.sessionBalance = null;
    this.accountCode = null;
    this.grants = loadStoredGrants(this.#d.storage, NETWORK.chainId);
    this.changes.notify();
    if (!account) return;
    const [session, code] = await Promise.all([
      this.#d.keys.load(account, NETWORK.chainId).catch(() => null),
      this.#readCode(account).catch(() => null),
    ]);
    if (this.account !== account) return;
    this.session = session;
    this.accountCode = code;
    await Promise.all([this.refreshBalance(), ...this.mine().map((g) => this.#refreshGrant(g.grant))]);
    this.changes.notify();
  }

  /** Reads the session key again without clearing the rest: the automations service makes it on first use. */
  async reloadKey(): Promise<void> {
    const account = this.account;
    if (!account) return;
    const session = await this.#d.keys.load(account, NETWORK.chainId).catch(() => null);
    if (this.account !== account || session?.address === this.session?.address) return;
    this.session = session;
    await this.refreshBalance();
  }

  /** Permissions this account granted (others stay saved, just not shown). */
  mine(): StoredGrant[] {
    return this.grants.filter((g) => this.account && g.grant.account.toLowerCase() === this.account.toLowerCase());
  }

  /** Runs one user action at a time; its result or error becomes `message`. */
  async run(scope: PermissionsScope, fn: () => Promise<string | void>): Promise<void> {
    if (this.busy) return;
    this.busy = scope;
    this.message = null;
    this.changes.notify();
    try {
      const done = await fn();
      if (done) this.message = { scope, tone: "ok", text: done };
    } catch (err) {
      this.message = { scope, tone: "error", text: errorText(err) };
    } finally {
      this.busy = null;
      this.changes.notify();
    }
  }

  async refreshBalance(): Promise<void> {
    const [balance, price] = this.session
      ? await Promise.all([this.#d.redeemer.balance(this.session.address).catch(() => null), this.#d.redeemer.gasPrice().catch(() => null)])
      : [null, null];
    this.sessionBalance = balance;
    this.feePerPayment = price === null ? null : REDEMPTION_GAS_BUDGET * price;
    this.changes.notify();
  }

  /** How many automatic payments the key's gas money pays for now, or null when that cannot be worked out. */
  get paymentsCovered(): number | null {
    return paymentsCovered(this.sessionBalance, this.feePerPayment);
  }

  async createKey(): Promise<string> {
    this.session = await this.#d.keys.create(this.#account(), NETWORK.chainId);
    await this.refreshBalance();
    return "Key created. Add gas money to it before the first automatic payment.";
  }

  async deleteKey(): Promise<string> {
    let back = "";
    if ((this.sessionBalance ?? 0n) > 0n) back = (await this.returnGas()) + " ";
    await this.#d.keys.remove(this.#account(), NETWORK.chainId);
    this.session = null;
    this.sessionBalance = null;
    return `${back}Key deleted. Permissions granted to it can no longer be used.`;
  }

  /** Sends `amount` ETH (the user's choice, checked by parseGasAmount) from the wallet to the session key. */
  async fund(amount: string = GAS_FUND_ETH): Promise<string> {
    const parsed = parseGasAmount(amount);
    if ("problem" in parsed) throw new Error(`${parsed.problem} Nothing was sent: type another amount and send again.`);
    // The key's gas is used only by permissions, which need MetaMask's smart account: no money goes to it
    // before the account is one, or from an account that cannot become one.
    const kind = accountKind(await this.#readCode(this.#account()).catch(() => null), this.#d.framework);
    if (kind === "plain") throw new Error("Upgrade your account to MetaMask's smart account first (your account at the top right, then Upgrade to smart account). The key's gas money is only used after that, so nothing was sent.");
    if (kind === "other-delegate" || kind === "contract") throw new Error("This account cannot use MetaMask permissions (it already uses another smart-account contract, or is a contract), so no gas money was sent.");
    const value = parsed.wei;
    await this.#sendOnAppNetwork({ from: this.#account(), to: this.#session().address, value: `0x${value.toString(16)}` });
    const before = this.sessionBalance ?? 0n;
    for (let i = 0; i < 60; i++) {
      await sleep(2000);
      await this.refreshBalance();
      if (this.sessionBalance === null) return "Sent. The app cannot read the key's balance from the network right now; press Refresh in a moment.";
      if (this.sessionBalance > before) return "Gas money arrived.";
    }
    return "Sent. The balance updates once the transaction is mined; press Refresh in a moment.";
  }

  async returnGas(): Promise<string> {
    const result = await this.#d.redeemer.returnGasMoney(this.#session().signer, this.#account());
    await this.refreshBalance();
    return result ? `Sent ${formatEther(result.amount)} ETH back to your account.` : "The key holds too little to pay the fee for sending it back.";
  }

  async request(form: PermissionForm): Promise<string> {
    const account = this.#account();
    const session = this.#session();
    const token = AUTOMATIC_TOKENS.find((t) => t.symbol === form.asset);
    const asset: GrantAsset = token ? { kind: "erc20", token: token.address as Address } : { kind: "native" };
    if (form.payees.length === 0) throw new Error("Pick at least one contact, or All contacts.");
    const payees = [...form.payees];
    const days = Number(form.days);
    if (!(days > 0)) throw new Error("Type how many days the permission lasts.");
    let periodAmount: bigint;
    try {
      periodAmount = parseAmount(asset, form.amount);
    } catch {
      throw new Error("Type the amount as a number, like 0.01.");
    }
    // parseEther reads "-1" as a negative amount; only a positive one can be a limit.
    if (periodAmount <= 0n) throw new Error("The amount must be more than 0. Type a larger amount, like 0.01.");

    const { parsed } = await getSupportedPermissions(this.#d.provider);
    const support = checkSupport(parsed, asset.kind === "native" ? "native-token-periodic" : "erc20-token-periodic", NETWORK.chainId);
    if (!support.supported) throw new Error(`MetaMask cannot grant this permission: ${support.reasons.join(" ")} Update MetaMask to 13.23.0 or later.`);

    const latest = (await this.#d.provider.request({ method: "eth_getBlockByNumber", params: ["latest", false] })) as { timestamp: string };
    const start = Number.parseInt(latest.timestamp, 16);
    const request: GrantRequest = {
      chainId: NETWORK.chainId,
      account,
      sessionAccount: session.address,
      asset,
      periodAmount,
      periodSeconds: form.periodSeconds,
      startTime: start,
      expiry: start + Math.round(days * 86400),
      payees,
    };
    const problems = validateGrantRequest(request);
    if (problems.length > 0) throw new Error(problems.join(" "));

    const answer = await requestPermission(this.#d.provider, request, JUSTIFICATION).catch(async (err) => {
      // MetaMask upgrades the account first; a failed upgrade surfaces here as a vague error.
      this.accountCode = await this.#readCode(account).catch(() => null);
      throw err;
    });
    this.accountCode = await this.#readCode(account).catch(() => this.accountCode);
    const verified = verifyGrant(request, answer.response, this.#d.framework);
    if (!verified.ok) throw new Error(`The app will not use what MetaMask signed: ${verified.problems.join(" ")} Revoke it in MetaMask (menu → Permissions).`);
    const stored: StoredGrant = { grant: verified.grant, request, createdAt: Date.now(), notes: verified.notes };
    this.grants = [stored, ...this.grants];
    this.#save();
    await this.#refreshGrant(verified.grant);
    return `Permission granted: ${amountText(verified.grant.asset, verified.grant.periodAmount)} per ${periodName(verified.grant.periodSeconds)}.`;
  }

  async revoke(stored: StoredGrant): Promise<string> {
    const delegation = decodeContext(stored.grant.context).delegations[0]!;
    await this.#sendOnAppNetwork({ from: this.#account(), to: stored.grant.delegationManager, data: disableDelegationCalldata(delegation) });
    for (let i = 0; i < 60; i++) {
      await sleep(2000);
      await this.#refreshGrant(stored.grant);
      const s = this.chainState.get(stored.grant.delegationHash);
      if (typeof s === "object" && s.revoked) return "Permission revoked.";
    }
    return "Revocation sent. It shows here once the transaction is mined.";
  }

  /**
   * Sends from the user's account only when MetaMask is on the app's network (#404): on another one the gas
   * money would go out as that network's real ETH, or the revocation would land where the permission is not.
   * The chainId also goes with the transaction, so MetaMask refuses it if the network changes in between.
   */
  async #sendOnAppNetwork(tx: { from: Address; to: Address; value?: Hex; data?: Hex }): Promise<void> {
    const walletChainId = Number.parseInt(String(await this.#d.provider.request({ method: "eth_chainId" })), 16);
    if (walletChainId !== NETWORK.chainId) {
      throw new Error(`MetaMask is on another network than the app, so nothing was sent. Switch MetaMask to ${NETWORK.name}, then try again.`);
    }
    await this.#d.provider.request({ method: "eth_sendTransaction", params: [{ ...tx, chainId: `0x${NETWORK.chainId.toString(16)}` }] });
  }

  forget(stored: StoredGrant): void {
    this.grants = this.grants.filter((g) => g.grant.delegationHash !== stored.grant.delegationHash);
    this.#save();
    this.changes.notify();
  }

  async refreshGrant(stored: StoredGrant): Promise<void> {
    await this.#refreshGrant(stored.grant);
  }

  async #refreshGrant(grant: Grant): Promise<void> {
    try {
      this.chainState.set(grant.delegationHash, await this.#d.redeemer.state(grant));
    } catch (err) {
      this.chainState.set(grant.delegationHash, errorText(err));
    }
    this.changes.notify();
  }

  async #readCode(account: Address): Promise<Hex> {
    return (await this.#d.provider.request({ method: "eth_getCode", params: [account, "latest"] })) as Hex;
  }

  #save(): void {
    if (!saveStoredGrants(this.#d.storage, NETWORK.chainId, this.grants)) {
      this.message = { scope: "grants", tone: "error", text: "Permissions could not be saved, so they are kept only until you reload. Start the chat server, then reload the page." };
    }
  }

  #account(): Address {
    if (!this.account) throw new Error("No MetaMask account is connected. Connect MetaMask, then try again.");
    return this.account;
  }

  #session(): SessionKey {
    if (!this.session) throw new Error("There is no session key yet. Create the session key above, then try again.");
    return this.session;
  }
}
