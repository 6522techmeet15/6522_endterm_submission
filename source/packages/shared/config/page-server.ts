import { loadEnv, type Plugin, type UserConfig } from "vite";
import { join } from "node:path";
import { DATA_DIR, loadSettings, pageSettings, REPO_ROOT, type Settings } from "./settings.mjs";
import { cowFor } from "./cow.js";
import { appRpcUrl, LIGHT_CLIENT, offeredNetworks } from "./networks.js";

/** Server setup of the wallet page (apps/web), shared with the MCP server and the tests. */

// frame-ancestors only works as an HTTP header, so a deployed build needs these from its host too.
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

export const CONNECT_SRC_PLACEHOLDER = "%CONNECT_SRC%";

/** Allowed only when a WalletConnect project ID is set. */
export const WALLETCONNECT_ORIGINS: readonly string[] = Object.freeze([
  "wss://relay.walletconnect.org",
  "https://rpc.walletconnect.org",
  "https://verify.walletconnect.org",
  "https://verify.walletconnect.com",
]);

function serverUrls(s: Settings): { chat: string; reader: string } {
  return {
    chat: `http://127.0.0.1:${s["ports.chat_server"]}`,
    reader: s["document_reader.url"] || `http://127.0.0.1:${s["ports.document_reader"]}`,
  };
}

/** The CSP connect-src list, from the same settings the page uses. A bad address throws SettingsError. */
export function connectSrc(env: Readonly<Record<string, string | undefined>>): string {
  const settings = loadSettings({ env });
  const urls = serverUrls(settings);
  // The control server (Settings > System) is on 127.0.0.1 only; see scripts/ethps/control.mjs.
  const list = ["'self'", new URL(urls.chat).origin, new URL(urls.reader).origin, `http://127.0.0.1:${settings["ports.control"]}`];
  if (settings["wallet.walletconnect_project_id"]) list.push(...WALLETCONNECT_ORIGINS);
  // Every network the page may switch to (offeredNetworks). The page reads the chain only through the chat
  // server's relay (/rpc), so no node ever sees this computer's address; only a node on this computer (Anvil)
  // may be reached directly. Anything that tries another node from the page is refused here instead of
  // leaking the address. Limit orders: CoW's order book on that network (the local stub on Anvil). The light
  // client (Helios) reaches its nodes through the chat server, never directly; data: is its WebAssembly,
  // built into its file as a data: URL (fetching it sends nothing out).
  for (const network of offeredNetworks(settings)) {
    const rpcUrl = appRpcUrl(network, settings["network.use_public_rpc"]);
    if (rpcUrl && /^(127\.0\.0\.1|localhost|\[::1\])$/.test(new URL(rpcUrl).hostname)) list.push(new URL(rpcUrl).origin);
    const cow = cowFor(network.key, settings["ports.cow_stub"]);
    if (cow) list.push(new URL(cow.apiBaseUrl).origin);
    if (network.key in LIGHT_CLIENT) list.push("data:");
  }
  return [...new Set(list)].join(" ");
}

/** Whether the page may run a light client on a network it offers (its script-src must allow WebAssembly). */
export function usesLightClient(env: Readonly<Record<string, string | undefined>>): boolean {
  return offeredNetworks(loadSettings({ env })).some((network) => network.key in LIGHT_CLIENT);
}

/** Fills a CSP placeholder. index.html must have it; other pages (the dev-only preauth lab) may not. */
export function fillPlaceholder(name: string, placeholder: string, value: () => string): Plugin {
  return {
    name,
    transformIndexHtml(html, ctx) {
      if (!html.includes(placeholder)) {
        if (!ctx.filename.endsWith("/index.html")) return html;
        throw new Error(`The page's index.html no longer contains ${placeholder}, so its CSP cannot be filled in. Put it back in the CSP meta tag.`);
      }
      return html.replaceAll(placeholder, value());
    },
  };
}

/** The user data folder, where .env lives (the repository in a clone). Only VITE_* values reach the page. */
export const ENV_DIR = DATA_DIR;

/** The shell wins over .env, as in the Python servers. */
export function pageEnv(mode: string): Record<string, string | undefined> {
  return { ...loadEnv(mode, ENV_DIR, ""), ...process.env };
}

/**
 * What the page server may read from disk (#521). In a clone the user data folder is the repository itself
 * (settings data_dir), so Vite's default, the whole workspace, served general.db, the automatic-payments session key
 * (session-keys/, 0600 on disk) and the local settings through /@fs/ to anything on this computer, with no token.
 * - allow: only the folders the page loads code from. User data in the repository root is outside them.
 * - deny: Vite's own defaults, and every file the servers keep in the data folder, wherever it sits, in case a
 *   data folder ever ends up inside an allowed one.
 */
export function pageFs(root: string = REPO_ROOT): { allow: string[]; deny: string[] } {
  return {
    allow: ["apps/web", "packages", "node_modules"].map((dir) => join(root, dir)),
    deny: [
      // Vite's defaults (setting deny replaces them).
      ".env",
      ".env.*",
      "*.{crt,pem}",
      "**/.git/**",
      // The data folder: general.db (and the older contacts.db, and SQLite's -wal/-shm/-journal files), the
      // session keys, ethps.local.toml, .ethps-local/ (logs, turns, run state) and the local chain's state.
      "*.db",
      "*.db-*",
      "*.sqlite",
      "*.sqlite-*",
      "**/session-keys",
      "**/session-keys/**",
      "ethps.local.toml",
      "**/.ethps-local",
      "**/.ethps-local/**",
      "**/.anvil/**",
    ],
  };
}

/**
 * Vite settings both pages share. A wrong ethps.toml setting stops the server here.
 * cors: false because the page's files hold its tokens (VITE_CHAT_TOKEN and the others): Vite would otherwise let
 * a page on any other localhost port read them. The page loads its own files, which needs no CORS.
 */
export function sharedPageConfig(env: Readonly<Record<string, string | undefined>>): UserConfig {
  return {
    envDir: ENV_DIR,
    define: { __ETHPS_SETTINGS__: JSON.stringify(pageSettings(loadSettings({ env }))) },
    plugins: [fillPlaceholder("wallet-page-connect-src", CONNECT_SRC_PLACEHOLDER, () => connectSrc(env))],
    server: { headers: { ...SECURITY_HEADERS }, cors: false, fs: pageFs() },
    preview: { headers: { ...SECURITY_HEADERS }, cors: false },
  };
}
