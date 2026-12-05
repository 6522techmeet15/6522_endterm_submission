// Types for anvil-guard.mjs.
import type { IncomingHttpHeaders, Server } from "node:http";

export const EXTENSION_ORIGIN_SCHEMES: readonly string[];
export function anvilGuardRefusal(headers: IncomingHttpHeaders, port: number): "host" | "origin" | null;
export function freeLoopbackPort(): Promise<number>;
export function startAnvilGuard(options: { port: number; upstreamPort: number }): Promise<Server>;
export function waitForAnvil(url: string, timeoutMs: number, gaveUp?: () => boolean): Promise<boolean>;
