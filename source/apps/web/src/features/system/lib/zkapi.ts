import type { ZkapiClient } from "@/features/system/lib/control";

/** Where the zkAPI client ETHPS runs stands, for Settings > System. */
export type ZkapiStage = "unsupported" | "not-installed" | "password" | "starting" | "funding" | "depositing" | "active" | "attention";

const DEPOSITING = new Set(["deposit_pending", "confirming", "approval_pending", "finalize_pending"]);
const WAITING = new Set(["ready", "waiting_funds"]);

export function zkapiStage(zk: ZkapiClient): ZkapiStage {
  if (!zk.supported) return "unsupported";
  if (!zk.installed) return "not-installed";
  if (!zk.passwordSaved) return "password";
  if (!zk.running || !zk.wallet) return "starting";
  if (zk.wallet.funded) return "active";
  const phase = zk.funding?.phase ?? "";
  // Enough ETH arrived: the client sends the deposit by itself, then waits for it to be confirmed.
  if (DEPOSITING.has(phase) || (WAITING.has(phase) && zk.funding?.enough === true)) return "depositing";
  if (phase === "waiting_funds" || phase === "ready" || phase === "") return "funding";
  return "attention";
}

/**
 * A withdrawal of the deposit is being quoted, is reserved, or is under way. The client saves a withdrawal with its
 * destination; without one, its "waiting_settlement" only means the last chat messages' cost is not settled yet.
 */
export function withdrawalUnderWay(zk: ZkapiClient): boolean {
  if (zk.withdraw && ["quoting", "quoted", "withdrawing"].includes(zk.withdraw.step)) return true;
  return Boolean(zk.withdrawal?.destination && !["ready", "no_note", "complete"].includes(zk.withdrawal.phase));
}

const units = (value: string | null | undefined, decimals: number): number | null => (value && /^\d{1,40}$/.test(value) ? Number(value) / 10 ** decimals : null);

/** An amount in ETH from wei or gwei, at most 6 decimals ("0.002936"), or null. */
export function ethText(value: string | null | undefined, unit: "wei" | "gwei"): string | null {
  const eth = units(value, unit === "wei" ? 18 : 9);
  return eth === null ? null : String(Number(eth.toFixed(6)));
}

/**
 * What is still to send to open the deposit, in ETH rounded up to 4 decimals: the client's quote of the deposit and its
 * network fee at its fee ceiling, less what arrived (#508). Null without a quote, or when nothing more is needed.
 */
export function sendAtLeast(sendWei: string | null | undefined): string | null {
  const eth = units(sendWei, 18);
  return eth === null || eth === 0 ? null : (Math.ceil(eth * 1e4) / 1e4).toFixed(4);
}

const SETTINGS = "Settings > zkAPI";

/**
 * The note under the chat box for the zkAPI client ETHPS runs (#508, #509): what it still needs before messages can be
 * paid, pointing to Settings > zkAPI. Whether it runs is its own /healthz (`running`), which answers at once: not the
 * chat server's /models check, which waits on zkAPI's catalog over the internet and can time out while the client
 * runs. `local`: messages are answered by the local model meanwhile (fallback = "local"). Null when ETHPS does not run
 * the client here (not built for this computer, or not installed): the client is then the user's own, at base_url.
 */
export function ethpsClientNote(zk: ZkapiClient, local: boolean): string | null {
  const stage = zkapiStage(zk);
  if (stage === "unsupported" || stage === "not-installed") return null;
  const until = local ? "Until then, messages are answered by the model on this computer, which can take a minute or more." : "Until then, messages fail.";
  switch (stage) {
    case "password":
      return `zkAPI needs its Sepolia access password before the chat can use it. Enter it in ${SETTINGS}. ${until}`;
    case "starting":
      return zk.running ? "" : `The zkAPI client is not running yet: ETHPS starts it by itself (its first start prepares its wallet, which takes up to a minute). ${until}`;
    case "funding": {
      const arrived = ethText(zk.funding?.ethBalanceWei, "wei");
      if (!arrived || arrived === "0") return `zkAPI has no deposit yet: Add money in ${SETTINGS}. ${until}`;
      return zk.funding?.enough === false
        ? `The ETH sent for zkAPI's deposit (${arrived} ETH) does not cover the deposit and its network fee yet. ${SETTINGS} says how much more to send. ${until}`
        : `The ETH for zkAPI's deposit arrived, and the deposit is not open yet (${SETTINGS} shows where it stands). ${until}`;
    }
    case "depositing":
      return `zkAPI's deposit is waiting for confirmation on Sepolia, which takes a few minutes. ${until}`;
    case "attention":
      return `zkAPI's deposit needs attention: see ${SETTINGS}. ${until}`;
    case "active":
      return withdrawalUnderWay(zk) ? `zkAPI's deposit is being withdrawn, so the chat cannot use it until a new deposit is open (${SETTINGS}). ${until}` : "";
  }
}
