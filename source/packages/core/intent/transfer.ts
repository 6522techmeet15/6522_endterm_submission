import { z } from "zod";

// Token values are strings because JS Number cannot represent uint256 precisely.
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
/** A non-negative integer as decimal text, no leading zeros: how amounts travel (raw units). */
export const uintString = z.string().regex(/^(0|[1-9][0-9]*)$/);

export const NativeTransferIntentSchema = z.object({
  schemaVersion: z.literal("1.0"),
  kind: z.literal("native_transfer"),
  chainId: z.number().int().positive(),
  recipient: address,
  amountWei: uintString,
  reason: z.string().max(240).optional(),
}).strict();

/**
 * ERC-20 `transfer(recipient, amountRaw)` on the `token` contract. `token` is always the contract
 * address, never a symbol. `tokenTrust` records whether the token was on the app's trusted list
 * when the proposal was made; it is set by code from the registry, never by the model, and the
 * controller compares it with the registry again before execution.
 */
export const Erc20TransferIntentSchema = z.object({
  schemaVersion: z.literal("1.0"),
  kind: z.literal("erc20_transfer"),
  chainId: z.number().int().positive(),
  recipient: address,
  token: address,
  /** Amount in the token's smallest unit. */
  amountRaw: uintString,
  tokenTrust: z.enum(["listed", "unlisted"]),
  reason: z.string().max(240).optional(),
}).strict();

export const TransferIntentSchema = z.discriminatedUnion("kind", [NativeTransferIntentSchema, Erc20TransferIntentSchema]);

/**
 * Remove an ERC-20 allowance: `approve(spender, 0)` on the `token` contract. There is deliberately
 * no amount field: a revoke can only ever set the allowance to zero, so no model output can turn it
 * into a grant. `tokenTrust` is set by code from the trusted list, as for transfers.
 */
export const Erc20RevokeIntentSchema = z.object({
  schemaVersion: z.literal("1.0"),
  kind: z.literal("erc20_revoke"),
  chainId: z.number().int().positive(),
  token: address,
  spender: address,
  tokenTrust: z.enum(["listed", "unlisted"]),
  reason: z.string().max(240).optional(),
}).strict();

export type NativeTransferIntent = z.infer<typeof NativeTransferIntentSchema>;
export type Erc20TransferIntent = z.infer<typeof Erc20TransferIntentSchema>;
export type TransferIntent = NativeTransferIntent | Erc20TransferIntent;
export type Erc20RevokeIntent = z.infer<typeof Erc20RevokeIntentSchema>;
