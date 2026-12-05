// Types for settings.mjs. Keys and types must match settings-schema.json (settings.test.ts checks).

/** Every setting, keyed by dotted name. Decimals are strings ("1.5"). */
export interface Settings {
  readonly "ports.web": number;
  readonly "ports.chat_server": number;
  readonly "ports.document_reader": number;
  readonly "ports.anvil": number;
  readonly "ports.mcp": number;
  readonly "ports.ollama": number;
  readonly "ports.control": number;
  readonly "ports.cow_stub": number;
  readonly "ports.zkapi_client": number;
  readonly "fallback_ports.web": readonly number[];
  readonly "fallback_ports.chat_server": readonly number[];
  readonly "fallback_ports.document_reader": readonly number[];
  readonly "fallback_ports.anvil": readonly number[];
  readonly "fallback_ports.mcp": readonly number[];
  readonly "fallback_ports.ollama": readonly number[];
  readonly "fallback_ports.control": readonly number[];
  readonly "fallback_ports.zkapi_client": readonly number[];
  readonly "app.debug": boolean;
  readonly "app.log_level": "debug" | "info" | "warning" | "error";
  /** A key of packages/contracts/networks/networks.json "networks". */
  readonly "network.name": string;
  readonly "network.rpc_url": string;
  readonly "network.use_public_rpc": boolean;
  readonly "network.local_chain_id": number;
  readonly "web.origins": readonly string[];
  readonly "web.sent_transfer_poll_s": number;
  readonly "web.activity_flush_s": number;
  readonly "web.context_max_chars": number;
  readonly "web.max_proposals": number;
  readonly "web.proposal_ttl_s": number;
  readonly "chat_server.read_timeout_s": number;
  readonly "chat_server.judge_timeout_s": number;
  readonly "document_reader.url": string;
  readonly "document_reader.read_timeout_s": number;
  readonly "document_reader.javascript_pages": boolean;
  readonly "document_reader.sandbox.timeout_s": number;
  readonly "document_reader.sandbox.cpu_limit_s": number;
  readonly "document_reader.sandbox.memory_limit_mb": number;
  readonly "document_reader.sandbox.max_output_mb": number;
  readonly "rate_limits.chat_per_min": number;
  readonly "rate_limits.rpc_per_min": number;
  readonly "rate_limits.light_per_min": number;
  readonly "rate_limits.explorer_per_min": number;
  readonly "rate_limits.documents_per_min": number;
  readonly "rate_limits.max_concurrent_chats": number;
  readonly "rate_limits.max_concurrent_documents": number;
  readonly "model.provider": "ollama" | "openrouter" | "anthropic" | "claude_cli" | "zkapi";
  readonly "model.model": string;
  readonly "model.base_url": string;
  readonly "model.max_tokens": number;
  readonly "model.effort": "low" | "medium" | "high" | "xhigh" | "max";
  readonly "model.timeout_s": number;
  readonly "model.local.base_url": string;
  readonly "model.local.name": string;
  readonly "model.local.api": "ollama" | "openai";
  readonly "model.local.think": boolean | null;
  readonly "model.local.ctx_size": number;
  readonly "model.local.keep_alive_min": number;
  readonly "model.local.llama_server_path": string;
  readonly "model.local.model_file": string;
  readonly "model.claude_cli.command": string;
  readonly "model.claude_cli.config_dir": string;
  readonly "model.claude_cli.timeout_s": number;
  readonly "model.zkapi.base_url": string;
  readonly "model.zkapi.route_base_url": string;
  readonly "model.zkapi.judge_base_url": string;
  readonly "model.zkapi.fallback": "local" | "none";
  readonly "agent.max_tool_rounds": number;
  readonly "agent.max_tool_calls_per_round": number;
  readonly "wallet.default_limit_eth": string;
  readonly "wallet.limit_ceiling_eth": string;
  readonly "wallet.swap_slippage_bps": number;
  readonly "wallet.swap_max_price_deviation_bps": number;
  readonly "wallet.swap_price_window_s": number;
  readonly "wallet.priority_fee_gwei": string;
  readonly "wallet.walletconnect_project_id": string;
  readonly "wallet.server_session_keys": boolean;
  readonly "wallet.rejection_limit.max_failures": number;
  readonly "wallet.rejection_limit.window_min": number;
  readonly "general_db.path": string;
  readonly "chats.max_chats": number;
  readonly "chats.max_entry_chars": number;
  readonly "chats.max_blocked_messages": number;
  readonly "contacts.max_contacts": number;
  readonly "contacts.max_name_length": number;
  readonly "contacts.activity_max_list": number;
}

/** The settings the demo page may see (schema "page": true). */
export type PageSettingKey =
  | "ports.chat_server"
  | "ports.document_reader"
  | "ports.anvil"
  | "ports.control"
  | "ports.cow_stub"
  | "network.name"
  | "network.rpc_url"
  | "network.use_public_rpc"
  | "network.local_chain_id"
  | "web.sent_transfer_poll_s"
  | "web.activity_flush_s"
  | "web.context_max_chars"
  | "web.max_proposals"
  | "web.proposal_ttl_s"
  | "document_reader.url"
  | "rate_limits.documents_per_min"
  | "agent.max_tool_rounds"
  | "agent.max_tool_calls_per_round"
  | "wallet.default_limit_eth"
  | "wallet.limit_ceiling_eth"
  | "wallet.swap_slippage_bps"
  | "wallet.swap_max_price_deviation_bps"
  | "wallet.swap_price_window_s"
  | "wallet.priority_fee_gwei"
  | "wallet.walletconnect_project_id"
  | "wallet.server_session_keys"
  | "wallet.rejection_limit.max_failures"
  | "wallet.rejection_limit.window_min"
  | "chats.max_chats"
  | "chats.max_blocked_messages"
  | "contacts.max_contacts"
  | "contacts.max_name_length";
export type PageSettings = Pick<Settings, PageSettingKey>;

export interface SettingSpec {
  readonly type: "bool" | "bool_or_auto" | "int" | "int_list" | "decimal" | "string" | "url" | "url_list";
  readonly env?: readonly string[];
  readonly page?: boolean;
  readonly min?: number | string;
  readonly max?: number | string;
  readonly enum?: readonly string[];
  /** "path#key": the allowed values are the keys of that JSON file's object `key` (filled into enum on load). */
  readonly enum_from?: string;
  readonly empty?: boolean;
  readonly lower?: boolean;
  readonly min_items?: number;
}

export interface SettingsSchema {
  readonly settings: Readonly<Record<keyof Settings, SettingSpec>>;
  readonly checks?: readonly (
    | { readonly smaller: keyof Settings; readonly larger: keyof Settings; readonly message: string }
    | { readonly distinct: readonly string[]; readonly message: string }
  )[];
}

export const REPO_ROOT: string;
export const SCHEMA_FILE: string;
export const IGNORE_LOCAL_ENV: string;
/** Where .env and ethps.local.toml are (install.mjs dataDir()). */
export const DATA_DIR: string;
/** KEY=VALUE pairs of `data`/.env (the first line for a key wins); empty when there is none. */
export function readDotenv(data: string): Record<string, string>;

export class SettingsError extends Error {}

export function schema(): SettingsSchema;

export function loadSettings(options?: {
  /** Default: the shell's variables over the repository's .env. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Where ethps.toml is. Default: the repository (or installed copy). */
  readonly root?: string;
  /** Where .env and ethps.local.toml are. Default: `root` when given, else DATA_DIR. */
  readonly dataDir?: string;
  readonly ignoreLocal?: boolean;
}): Settings;

export function pageSettings(all: Settings): PageSettings;

/** A service with a port in [ports] and [fallback_ports]. */
export type PortService = "web" | "chat_server" | "document_reader" | "anvil" | "mcp" | "ollama" | "control";

export function portChoices(settings: Settings, service: PortService): number[];

export function portOverrides(ports: Partial<Readonly<Record<PortService, number>>>): Record<string, string>;

export function clearSettingsCache(): void;
