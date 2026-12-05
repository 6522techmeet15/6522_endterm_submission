/** Minimal audit event envelope. Callers must not put raw prompts, secrets or personal data here. */
export type AuditEventType =
  | "intent.proposed"
  | "intent.validated"
  | "policy.allowed"
  | "policy.denied"
  /** Too many proposals were rejected by checks; new proposals wait for the user. */
  | "policy.proposals_paused"
  | "policy.proposals_resumed"
  /** The user changed the most ETH one agent transfer or swap may move (page Settings). */
  | "policy.limit_changed"
  | "approval.requested"
  | "approval.granted"
  | "approval.rejected"
  | "approval.untrusted_token_acknowledged"
  | "automation.authorised"
  | "automation.fallback"
  | "automation.session_signing"
  | "wallet.sign_requested"
  | "transaction.broadcast"
  | "transaction.confirmed"
  | "transaction.failed";

export interface AuditEvent {
  readonly schemaVersion: "1.0";
  readonly eventId: string;
  readonly occurredAt: string;
  readonly type: AuditEventType;
  readonly requestId: string;
  readonly chainId?: number;
  readonly transactionDigest?: string;
  readonly transactionHash?: `0x${string}`;
  readonly reasonCode?: string;
  /** ERC-20 transfers: the token contract; swaps: the token bought. Plus whether it is on the app's trusted list. */
  readonly tokenAddress?: `0x${string}`;
  readonly tokenListed?: boolean;
}
