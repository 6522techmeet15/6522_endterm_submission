import { sha256, toUtf8Bytes } from "ethers";
import type { UnsignedTransaction } from "../wallet/types.js";

/** The parts of a dollar-to-ETH conversion the digest binds (see ProposalConversion). */
export interface DigestConversion {
  readonly usdCents: string;
  readonly answer: string;
  readonly decimals: number;
  readonly roundId: string;
  readonly updatedAt: number;
  readonly feed: string;
}

/**
 * Deterministic digest for this prototype's transaction preview.
 * This is a preview-binding mechanism, NOT a wallet signature and NOT a complete
 * canonical Ethereum transaction hash. It binds chainId/from/to/value/data and, when present,
 * the gas limit. Fee fields and nonce are chosen by the user inside the wallet UI.
 *
 * Uses ethers' sha256 (not node:crypto) so it runs in the browser next to the wallet.
 * The digest is computed and checked by the trusted controller; on its own it is not authorization.
 */
export function approvalDigest(tx: UnsignedTransaction, conversion?: DigestConversion): string {
  const canonical = JSON.stringify({
    chainId: tx.chainId,
    from: tx.from.toLowerCase(),
    to: tx.to.toLowerCase(),
    value: tx.value.toString(),
    data: tx.data.toLowerCase(),
    ...(tx.gasLimit !== undefined ? { gasLimit: tx.gasLimit.toString() } : {}),
    // A dollar amount paid in ETH: the dollars and the price are part of what the user approves.
    ...(conversion !== undefined
      ? {
          conversion: {
            usdCents: conversion.usdCents,
            answer: conversion.answer,
            decimals: conversion.decimals,
            roundId: conversion.roundId,
            updatedAt: conversion.updatedAt,
            feed: conversion.feed.toLowerCase(),
          },
        }
      : {}),
  });
  return `sha256:${sha256(toUtf8Bytes(canonical)).slice(2)}`;
}
