// Types for chat-server.mjs.

export const PYTHON_MISSING_MESSAGE: string;
export const UV_MISSING_MESSAGE: string;
export const TOKEN_MISSING_MESSAGE: string;
export const START_FAILED_MESSAGE: string;
export function chatPortTakenMessage(ports: readonly number[]): string;

/** What answers on a port: our chat server (this token), nothing, or another program. */
export type PortState = "ours" | "none" | "other";
export function probeChatServer(port: number, token: string): Promise<PortState>;
export function allowedOrigins(webOrigins: readonly string[], pagePorts: readonly number[]): string;

export interface ChatServerOptions {
  readonly ports: readonly number[];
  readonly token: string;
  readonly root: string;
  readonly webOrigins: readonly string[];
  readonly pagePorts: readonly number[];
  readonly pathDirs?: readonly string[];
  readonly command?: readonly [string, ...string[]];
  readonly probe?: (port: number) => Promise<PortState>;
  readonly startWaitMs?: number;
  readonly log?: (line: string) => void;
}

export class ChatServer {
  constructor(options: ChatServerOptions);
  readonly port: number;
  readonly owned: boolean;
  ensure(): Promise<string | null>;
  stop(): void;
}
