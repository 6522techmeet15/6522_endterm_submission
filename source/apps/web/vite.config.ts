import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, mergeConfig } from "vite";
import { fillPlaceholder, pageEnv, sharedPageConfig, usesLightClient } from "../../packages/shared/config/page-server.js";
import { loadSettings } from "../../packages/shared/config/settings.mjs";

export const SCRIPT_SRC_PLACEHOLDER = "%SCRIPT_SRC%";

/**
 * A build emits no inline script; the dev server's nonce is only for React's hot-reload script.
 * 'wasm-unsafe-eval' only on a network with a light client (Helios is WebAssembly): it allows compiling
 * WebAssembly, not eval.
 */
export function scriptSrc(nonce: string | null, wasm = false): string {
  const self = wasm ? "'self' 'wasm-unsafe-eval'" : "'self'";
  return nonce ? `${self} 'nonce-${nonce}'` : self;
}

export default defineConfig(({ command, mode }) => {
  const nonce = command === "serve" ? randomBytes(16).toString("base64") : null;
  const env = pageEnv(mode);
  return mergeConfig(sharedPageConfig(env), {
    // ports.web: the chat server and the reader allow only this page's address (web.origins), so a
    // taken port stops the dev server instead of moving it to one they would refuse. 127.0.0.1 like
    // every ETHPS service: "localhost" can mean IPv6 only (Windows), where `ethps start` never saw it.
    server: { host: "127.0.0.1", port: loadSettings({ env })["ports.web"], strictPort: true },
    // No PostCSS plugins (Tailwind is the Vite plugin above), given inline so Vite never looks for a PostCSS
    // config in the folders above this one. The installed copy lives in the user's home folder: a stray
    // file there broke the page (a folder named package.json: EISDIR, #342), and a postcss.config.js
    // there would have run in the page server, outside the read-only copy (#67).
    css: { postcss: {} },
    plugins: [react(), tailwindcss(), fillPlaceholder("wallet-page-script-src", SCRIPT_SRC_PLACEHOLDER, () => scriptSrc(nonce, usesLightClient(env)))],
    resolve: { alias: [{ find: /^@\//, replacement: fileURLToPath(new URL("./src/", import.meta.url)) }] },
    ...(nonce ? { html: { cspNonce: nonce } } : {}),
  });
});
