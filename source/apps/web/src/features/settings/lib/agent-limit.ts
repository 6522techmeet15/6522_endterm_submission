import { formatEther, parseEther } from "ethers";
import type { KeyValueStorage } from "../../../lib/utils.js";

/**
 * The assistant's spending limit the user set in Settings: the most ETH one agent transfer or swap may
 * move. Kept in the chat server's general.db, one value per network. Storage is not trusted: every read
 * is checked again, and anything missing, malformed, zero or above the ceiling gives the default.
 * Only the Settings form writes it; no agent tool can.
 */
export const AGENT_LIMIT_KEY = "ethps.agent-limit.v1";

export type LimitInput = { readonly ok: true; readonly wei: bigint } | { readonly ok: false; readonly message: string };

/** Parses what the user typed in ETH ("0.5", "2"). At most 18 decimals, more than zero, at most the ceiling. */
export function parseLimitInput(text: string, ceilingWei: bigint): LimitInput {
  const value = text.trim();
  if (!/^\d+(\.\d+)?$/.test(value)) return { ok: false, message: "Enter an amount in ETH, for example 0.5." };
  let wei: bigint;
  try {
    wei = parseEther(value);
  } catch {
    return { ok: false, message: "Use at most 18 decimal places." };
  }
  if (wei <= 0n) return { ok: false, message: "The limit must be more than 0 ETH." };
  if (wei > ceilingWei) return { ok: false, message: `The limit can be at most ${formatLimit(ceilingWei)} ETH.` };
  return { ok: true, wei };
}

function readAll(storage: KeyValueStorage | null): Record<string, unknown> {
  try {
    const raw = storage?.getItem(AGENT_LIMIT_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The saved limit for this network, re-checked; the default when none is saved or it is not valid. */
export function loadAgentLimit(storage: KeyValueStorage | null, networkKey: string, defaultWei: bigint, ceilingWei: bigint): bigint {
  const saved = readAll(storage)[networkKey];
  if (typeof saved !== "string" || !/^[1-9]\d{0,40}$/.test(saved)) return defaultWei;
  const wei = BigInt(saved);
  return wei > 0n && wei <= ceilingWei ? wei : defaultWei;
}

/** Saves the limit for this network. False when storage is blocked: the limit then lasts for this page only. */
export function saveAgentLimit(storage: KeyValueStorage | null, networkKey: string, wei: bigint): boolean {
  if (!storage) return false;
  try {
    storage.setItem(AGENT_LIMIT_KEY, JSON.stringify({ ...readAll(storage), [networkKey]: wei.toString() }));
    return true;
  } catch {
    return false;
  }
}

/** "1", "0.25": the limit as the user would type it. */
export function formatLimit(wei: bigint): string {
  const eth = formatEther(wei);
  return eth.endsWith(".0") ? eth.slice(0, -2) : eth;
}
