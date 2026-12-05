import { ZeroAddress } from "ethers";
import { Erc20RevokeIntentSchema, type Erc20RevokeIntent } from "../intent/transfer.js";
import { checksumOrNull } from "../permissions/address-book.js";
import type { SpendingPolicy } from "../permissions/policy.js";
import { APPROVAL_NOT_REQUIRED, wrongChainMessage, type CheckResult, type TokenPolicyContext } from "./checks.js";

/**
 * Checks for removing an ERC-20 allowance. A revoke can only reduce what a spender may take, so
 * there is no amount or limit to check; what matters is that it is well formed, targets the right
 * network, that there is something to remove, and that it is not already on its way.
 */
const c = (id: CheckResult["id"], status: CheckResult["status"], message: string): CheckResult => ({ id, status, message });

export interface RevokeOfflineContext {
  readonly configuredChainId: number;
  /** The token's entry (or absence) in the trusted list, read from the registry each time. */
  readonly token: TokenPolicyContext;
}

export function runRevokeOfflineChecks(intent: Erc20RevokeIntent, policy: SpendingPolicy, ctx: RevokeOfflineContext): CheckResult[] {
  const out: CheckResult[] = [];
  out.push(
    Erc20RevokeIntentSchema.safeParse(intent).success
      ? c("schema", "pass", "Intent matches the revoke schema: approve(spender, 0).")
      : c("schema", "fail", "The assistant's revoke is incomplete or malformed, so it cannot be checked. Ask the assistant to propose it again."),
  );
  const spender = checksumOrNull(intent.spender);
  if (!spender) out.push(c("spender_valid", "fail", "The spender is not a valid Ethereum address. Ask the assistant to list your approvals again and use the spender it shows."));
  else if (spender === ZeroAddress) out.push(c("spender_valid", "fail", "The spender is the zero address, which cannot hold an allowance, so there is nothing to revoke. Ask the assistant to list your approvals again."));
  else out.push(c("spender_valid", "pass", "Spender is a valid address."));

  out.push(
    intent.chainId === ctx.configuredChainId
      ? c("chain_configured", "pass", "Proposal targets the configured network.")
      : c("chain_configured", "fail", wrongChainMessage(intent.chainId, ctx.configuredChainId)),
  );
  out.push(
    policy.allowedChainIds.includes(intent.chainId)
      ? c("policy_chain_allowed", "pass", "Chain is permitted by policy.")
      : c("policy_chain_allowed", "fail", `Chain ${intent.chainId} is not one this app allows. Switch your wallet to the network this app is set up for, then ask again.`),
  );
  if (ctx.token.listed !== (intent.tokenTrust === "listed")) {
    out.push(c("token_trusted", "fail", "The token's status on the trusted list differs from when this revoke was proposed. Propose it again."));
  } else if (ctx.token.listed) {
    out.push(c("token_trusted", "pass", "Token is on the app's trusted token list."));
  } else {
    out.push(
      c(
        "token_trusted",
        "warn",
        "Token is NOT on the app's trusted token list. Revoking calls its contract code; check the contract address. Revoking cannot give anyone more access.",
      ),
    );
  }
  out.push(
    policy.requireApproval
      ? c("approval_required", "pass", "Explicit user approval is required before the wallet is asked to sign.")
      : c("approval_required", "fail", APPROVAL_NOT_REQUIRED),
  );
  return out;
}

/** Live facts about the allowance, read by the controller through the user's own RPC. */
export interface RevokeOnlineState {
  /** `allowance(owner, spender)` now; null when it could not be read. */
  readonly allowanceRaw: bigint | null;
  /** Set when the token contract could not be read or its decimals changed. */
  readonly contractError?: string;
  /** True when this session already sent a revoke of the same token and spender that is not mined yet. */
  readonly revokePending: boolean;
}

export function runRevokeOnlineChecks(state: RevokeOnlineState): CheckResult[] {
  const out: CheckResult[] = [];
  out.push(
    state.contractError === undefined
      ? c("token_contract", "pass", "Token contract answers as an ERC-20 with the expected decimals.")
      : c("token_contract", "fail", `The token contract did not answer as expected, so the revoke was stopped. ${state.contractError} Check the token, then ask again.`),
  );
  if (state.allowanceRaw === null) out.push(c("allowance_exists", "fail", "Could not read the current allowance; cannot confirm there is anything to revoke."));
  else if (state.allowanceRaw === 0n) out.push(c("allowance_exists", "fail", "This spender has no allowance for this token, so there is nothing to revoke and no fee was spent. Ask the assistant to list your approvals to see which ones exist."));
  else out.push(c("allowance_exists", "pass", "The spender currently has an allowance; the revoke sets it to zero."));
  out.push(
    state.revokePending
      ? c("revoke_not_pending", "fail", "A revoke of this allowance was already sent and is not confirmed yet. Wait for it instead of paying twice.")
      : c("revoke_not_pending", "pass", "No revoke of this allowance is already on its way."),
  );
  return out;
}
