/**
 * Finding Tor on this computer (#329, #511): Settings > System's Tor guide and the setup page both ask whether a
 * SOCKS5 proxy answers on Tor's usual ports. No dependencies: the setup page runs before any package is installed.
 */
import { Buffer } from "node:buffer";
import { createConnection } from "node:net";

/**
 * True when a SOCKS5 proxy (Tor) answers on 127.0.0.1:`port`: it accepts the "no authentication" greeting.
 * Used by Settings > System's Tor guide (#329) and the setup page (#511) before ETHPS is switched to Tor.
 */
export function socksAnswers(port, { timeoutMs = 3000 } = {}) {
  return new Promise((resolveCheck) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const done = (ok) => {
      socket.destroy();
      resolveCheck(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("error", () => done(false));
    socket.once("close", () => done(false)); // closed without an answer (a no-op after one)
    socket.once("connect", () => socket.write(Buffer.from([5, 1, 0])));
    socket.once("data", (data) => done(data.length >= 2 && data[0] === 5 && data[1] === 0));
  });
}

/** Tor's usual ports: the tor service (9050) and Tor Browser while it is open (9150). */
export const TOR_PORTS = [9050, 9150];

/** The ports among TOR_PORTS where Tor answers now, in order. */
export async function torPorts(check = socksAnswers) {
  const found = [];
  for (const port of TOR_PORTS) if (await check(port)) found.push(port);
  return found;
}

/** LLM_PROXY_URL for Tor on `port` of this computer. */
export const torProxy = (port) => `socks5h://127.0.0.1:${port}`;
