import { verifyGrant, type Grant, type GrantAsset, type GrantRequest } from "../../../core/permissions/grant.js";
import type { AutomaticExecutor, AutomaticPayment, AutomaticPayOutcome, GrantLiveState } from "../../../core/validation/automation.js";
import type { DelegationFrameworkConfig } from "../../../shared/config/delegation.js";
import type { Address } from "../../../core/wallet/types.js";
import { decodeContext } from "../metamask/advanced-permissions.js";
import { erc20TransferExecution, nativeTransferExecution, type DelegationRedeemer, type Execution } from "./delegation-redeemer.js";
import type { SessionKeyStore } from "./session-key.js";

/**
 * Connects the access controller's automatic mode to MetaMask's Delegation Framework: finds the
 * permission for a payment, reads its live state and pays with the session key.
 *
 * Saved permissions come from browser storage, which is not trusted: every permission is rebuilt
 * from its signed delegation (`decodeContext`) and checked against its saved request again
 * (`verifyGrant`), so edited storage cannot make the app believe a permission is wider than what
 * the contracts enforce. The contracts enforce the signed terms either way.
 */

/** A permission as the lab or settings page saves it. */
export interface SavedGrant {
  readonly grant: Grant;
  readonly request: GrantRequest;
}

/** Gas set aside for one redemption when checking the session key can pay (first use costs most). */
export const REDEMPTION_GAS_BUDGET = 1_000_000n;

export class DelegationAutomaticExecutor implements AutomaticExecutor {
  readonly #redeemer: DelegationRedeemer;
  readonly #keys: SessionKeyStore;
  readonly #saved: () => readonly SavedGrant[];
  readonly #framework: DelegationFrameworkConfig;
  readonly #now: () => number;

  constructor(opts: {
    redeemer: DelegationRedeemer;
    keys: SessionKeyStore;
    saved: () => readonly SavedGrant[];
    framework: DelegationFrameworkConfig;
    now?: () => number;
  }) {
    this.#redeemer = opts.redeemer;
    this.#keys = opts.keys;
    this.#saved = opts.saved;
    this.#framework = opts.framework;
    this.#now = opts.now ?? Date.now;
  }

  async findGrant(account: Address, chainId: number, asset: GrantAsset, to?: Address): Promise<Grant | null> {
    const key = await this.#keys.load(account, chainId);
    if (!key) return null;
    const matching: Grant[] = [];
    for (const saved of this.#saved()) {
      const grant = this.#rebuild(saved);
      if (!grant) continue;
      if (grant.chainId !== chainId || !same(grant.account, account) || !same(grant.sessionAccount, key.address)) continue;
      if (grant.asset.kind !== asset.kind || (grant.asset.kind === "erc20" && asset.kind === "erc20" && !same(grant.asset.token, asset.token))) continue;
      matching.push(grant);
    }
    // Prefer one that names this recipient and is valid now; otherwise still return one
    // so the checks can say why it does not fit.
    const nowS = Math.floor(this.#now() / 1000);
    const live = (g: Grant) => nowS >= g.startTime && nowS < g.expiry;
    const coversTo = (g: Grant) => to === undefined || g.payees.some((p) => same(p, to));
    return matching.find((g) => live(g) && coversTo(g)) ?? matching.find(live) ?? matching[0] ?? null;
  }

  async liveState(grant: Grant): Promise<GrantLiveState> {
    const [state, sessionBalance] = await Promise.all([this.#redeemer.state(grant), this.#redeemer.balance(grant.sessionAccount)]);
    return {
      revoked: state.revoked,
      paused: state.paused,
      available: state.available,
      accountUpgraded: state.accountUpgraded,
      codeMismatches: state.codeMismatches,
      sessionBalance,
    };
  }

  /** A fixed budget, not an estimate: estimating a payment over the limit would revert. */
  async estimatedFee(): Promise<bigint> {
    return REDEMPTION_GAS_BUDGET * (await this.#redeemer.gasPrice());
  }

  async pay(grant: Grant, payment: AutomaticPayment): Promise<AutomaticPayOutcome> {
    const key = await this.#keys.load(grant.account, grant.chainId);
    if (!key || !same(key.address, grant.sessionAccount)) return { status: "refused", reason: "This browser no longer has the session key for this permission. Grant the permission again on the permissions page to pay automatically." };
    return this.#redeemer.redeem(key.signer, grant, execution(payment));
  }

  /** Several payments in one session-key transaction; refused as a whole if any one does not fit. */
  async payMany(items: readonly { readonly grant: Grant; readonly payment: AutomaticPayment }[]): Promise<AutomaticPayOutcome> {
    const first = items[0]?.grant;
    // error-message-ok: developer guard; the controller never calls payMany with an empty list
    if (!first) return { status: "refused", reason: "There was nothing to pay, so nothing was sent. No action is needed." };
    const key = await this.#keys.load(first.account, first.chainId);
    if (!key || items.some((i) => !same(i.grant.account, first.account) || !same(key.address, i.grant.sessionAccount))) {
      return { status: "refused", reason: "This browser no longer has the session key for these permissions. Grant the permission again on the permissions page to pay automatically." };
    }
    return this.#redeemer.redeemMany(key.signer, items.map((i) => ({ grant: i.grant, execution: execution(i.payment) })));
  }

  /** The permission as its signed delegation says, or null if it no longer checks out. */
  #rebuild(saved: SavedGrant): Grant | null {
    try {
      const decoded = decodeContext(saved.grant.context);
      const verified = verifyGrant(
        saved.request,
        { chainId: saved.request.chainId, to: saved.request.sessionAccount, delegationManager: saved.grant.delegationManager, context: saved.grant.context, ...decoded },
        this.#framework,
      );
      return verified.ok ? verified.grant : null;
    } catch {
      return null;
    }
  }
}

function execution(payment: AutomaticPayment): Execution {
  return payment.asset.kind === "native" ? nativeTransferExecution(payment.to, payment.amount) : erc20TransferExecution(payment.asset.token, payment.to, payment.amount);
}

function same(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
