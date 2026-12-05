// Types for local-chain.mjs.

export const ANVIL_CHAIN_ID: number;
export const ANVIL_HOST: string;
export const ANVIL_STATE_FILE: string;
export function anvilRpcUrl(port: number): string;
export function anvilArgs(port: number, stateFile: string | null): string[];
