/**
 * Automatic payments lab: a development page for MetaMask Advanced Permissions (ERC-7715).
 *
 * Open with `pnpm dev:web` at /preauth-lab.html. Steps: connect MetaMask, ask what it supports,
 * create and fund a session key, ask for a permission (MetaMask shows its own screen), then pay
 * with the session key, try payments the permission must refuse, and revoke it from the wallet.
 *
 * Trusted page code only: no model, no chat, no agent tools. The session key is created and
 * encrypted in this browser (packages/adapters/wallets/session/session-key.ts) and is never shown.
 * Granted permissions (public data: terms, the signed delegation, its hash) are kept in the chat
 * server's general.db so a reload does not lose them.
 */
import { formatEther, parseEther } from "viem";
import { grantCovers, validateGrantRequest, verifyGrant, type Grant, type GrantAsset, type GrantRequest } from "#packages/core/permissions/index.js";
import type { Address, Hex } from "#packages/core/wallet/index.js";
import { findMetaMaskProvider } from "#packages/adapters/wallets/metamask/metamask.js";
import {
  checkSupport,
  decodeContext,
  getGrantedPermissions,
  getSupportedPermissions,
  requestPermission,
  type Eip1193Like,
  type SupportedPermissions,
} from "#packages/adapters/wallets/metamask/advanced-permissions.js";
import {
  DelegationRedeemer,
  disableDelegationCalldata,
  erc20TransferExecution,
  nativeTransferExecution,
  type GrantChainState,
} from "#packages/adapters/wallets/session/delegation-redeemer.js";
import { BrowserSessionKeyStore, type SessionKey } from "#packages/adapters/wallets/session/session-key.js";
import { delegationFrameworkFor, delegationDesignator } from "#packages/shared/config/delegation.js";
import { AUTOMATIC_TOKENS, CHAT_SERVER_ORIGIN, CHAT_TOKEN, NETWORK, TOKENS } from "@/lib/config";
import { sanitizeContacts, type Contact } from "@/features/contacts/lib/contacts";
import { httpContactsRemote } from "@/features/contacts/lib/contacts-store";
import { ServerStorage } from "@/lib/server-storage";
import { amountText, parseAmount, periodName } from "@/features/transfers/lib/permissions";
import { APP_RPC_IS_DEFAULT_PUBLIC, APP_RPC_URL, relayFetch, loadStoredGrants, saveStoredGrants, toJson, type StoredGrant } from "@/features/transfers/lib/automation";

/* ------------------------------------------------------------------ config */

const FW = delegationFrameworkFor(NETWORK.key);
/** The app's own RPC for reads and the session key's transactions: the chat server's network relay (automation.ts). */
const RPC_URL = APP_RPC_URL;
const RPC_IS_DEFAULT_PUBLIC = APP_RPC_IS_DEFAULT_PUBLIC;
const JUSTIFICATION = "helloWorld lab: automatic test payments within this limit";
const FUND_AMOUNT = "0.005";
const USDC = AUTOMATIC_TOKENS[0]; // the network's first automatic-payment token (networks.json), if any

const redeemer = new DelegationRedeemer({ rpcUrl: RPC_URL, chainId: NETWORK.chainId, framework: FW, fetchFn: relayFetch() });
const keyStore = new BrowserSessionKeyStore();

/* ------------------------------------------------------------------ state */

const state: {
  provider: Eip1193Like | null;
  account: Address | null;
  walletChainId: number | null;
  clientVersion: string;
  accountCode: Hex | null;
  supported: SupportedPermissions | null;
  supportedRaw: unknown;
  session: SessionKey | null;
  sessionBalance: bigint | null;
  grants: StoredGrant[];
  chainState: Map<string, GrantChainState | string>;
  lastAnswer: unknown;
  busy: boolean;
} = {
  provider: null,
  account: null,
  walletChainId: null,
  clientVersion: "",
  accountCode: null,
  supported: null,
  supportedRaw: null,
  session: null,
  sessionBalance: null,
  grants: [],
  chainState: new Map(),
  lastAnswer: null,
  busy: false,
};

/* ------------------------------------------------------------------ helpers */

const $ = (id: string) => document.getElementById(id)!;
const esc = (v: unknown) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const onRightChain = () => state.walletChainId === NETWORK.chainId;

function log(text: string, kind: "ok" | "warn" | "bad" | "info" = "info"): void {
  const line = document.createElement("div");
  line.className = kind;
  line.textContent = `${new Date().toLocaleTimeString()}  ${text}`;
  $("log").prepend(line);
}

function errorText(err: unknown): string {
  const e = err as { code?: number; message?: string; shortMessage?: string; data?: unknown };
  const message = (e?.shortMessage ?? e?.message ?? String(err)).replace(/\p{Cc}/gu, " ").slice(0, 300);
  if (e?.code === 4001) return `You declined in MetaMask (4001: ${message}).`;
  let data = "";
  try {
    if (e?.data !== undefined) data = ` data=${JSON.stringify(e.data).slice(0, 400)}`;
  } catch {
    data = " data=(unreadable)";
  }
  return `${e?.code !== undefined ? `[${e.code}] ` : ""}${message}${data}`;
}

async function guarded(label: string, fn: () => Promise<void>): Promise<void> {
  if (state.busy) return;
  state.busy = true;
  render();
  try {
    await fn();
  } catch (err) {
    log(`${label}: ${errorText(err)}`, "bad");
  } finally {
    state.busy = false;
    render();
  }
}

/** Saved permissions: the chat server's general.db, like the chat page's (the chat page moves old browser copies there). */
const storage = await ServerStorage.load(`${CHAT_SERVER_ORIGIN}/state`, CHAT_TOKEN, fetch.bind(globalThis), null, []);
if (storage.loadError) log(storage.loadError, "warn");
storage.onError = (message) => log(message, "warn");
/** The chat page's contacts (read only here; they are added and edited in the chat page's Contacts panel). */
const savedContacts = await httpContactsRemote(`${CHAT_SERVER_ORIGIN}/contacts`, CHAT_TOKEN)
  .load(NETWORK.key)
  .catch(() => null);
const labContacts = sanitizeContacts(savedContacts?.contacts ?? [], [...TOKENS.map((t) => t.symbol), NETWORK.currencySymbol]).contacts;
function contacts(): Contact[] {
  return labContacts;
}
function loadGrants(): StoredGrant[] {
  return loadStoredGrants(storage, NETWORK.chainId);
}
function saveGrants(): void {
  if (!saveStoredGrants(storage, NETWORK.chainId, state.grants)) log("Could not save permissions; they will be lost on reload.", "warn");
}

function assetLabel(asset: GrantAsset): string {
  if (asset.kind === "native") return "ETH";
  return TOKENS.find((t) => t.address.toLowerCase() === asset.token.toLowerCase())?.symbol ?? short(asset.token);
}
function accountKind(code: Hex | null): { text: string; cls: string } {
  if (code === null) return { text: "unknown", cls: "muted" };
  if (code === "0x") return { text: "plain account (not upgraded yet; MetaMask offers the upgrade when you ask for a permission)", cls: "warn" };
  if (code.toLowerCase() === delegationDesignator(FW.statelessDelegator)) return { text: "MetaMask smart account (EIP-7702, pinned MetaMask delegator)", cls: "ok" };
  if (code.toLowerCase().startsWith("0xef0100")) return { text: `delegated to another contract: 0x${code.slice(8)} (not MetaMask's; do not use)`, cls: "bad" };
  return { text: "contract account", cls: "bad" };
}

/* ------------------------------------------------------------------ actions */

async function connect(): Promise<void> {
  const provider = findMetaMaskProvider() as unknown as Eip1193Like & { on?: (e: string, f: () => void) => void };
  const accounts = (await provider.request({ method: "eth_requestAccounts" })) as string[];
  state.provider = provider;
  state.account = (accounts[0] as Address | undefined) ?? null;
  state.walletChainId = Number.parseInt((await provider.request({ method: "eth_chainId" })) as string, 16);
  state.clientVersion = String(await provider.request({ method: "web3_clientVersion" }).catch(() => "unknown"));
  provider.on?.("accountsChanged", () => void guarded("Account changed", refreshWallet));
  provider.on?.("chainChanged", () => void guarded("Network changed", refreshWallet));
  log(`Connected ${state.account ? short(state.account) : "no account"} (${state.clientVersion}).`, "ok");
  await refreshWallet();
}

async function refreshWallet(): Promise<void> {
  if (!state.provider) return;
  const accounts = (await state.provider.request({ method: "eth_accounts" })) as string[];
  state.account = (accounts[0] as Address | undefined) ?? null;
  state.walletChainId = Number.parseInt((await state.provider.request({ method: "eth_chainId" })) as string, 16);
  state.accountCode = state.account ? ((await state.provider.request({ method: "eth_getCode", params: [state.account, "latest"] })) as Hex) : null;
  state.session = state.account ? await keyStore.load(state.account, NETWORK.chainId) : null;
  await refreshSessionBalance();
}

async function refreshSessionBalance(): Promise<void> {
  state.sessionBalance = state.session ? await redeemer.balance(state.session.address).catch(() => null) : null;
}

async function switchNetwork(): Promise<void> {
  await state.provider!.request({ method: "wallet_switchEthereumChain", params: [{ chainId: `0x${NETWORK.chainId.toString(16)}` }] });
  await refreshWallet();
}

async function askSupport(): Promise<void> {
  const { raw, parsed } = await getSupportedPermissions(state.provider!);
  state.supported = parsed;
  state.supportedRaw = raw;
  const native = checkSupport(parsed, "native-token-periodic", NETWORK.chainId);
  const erc20 = checkSupport(parsed, "erc20-token-periodic", NETWORK.chainId);
  log(`ETH per period: ${native.supported ? "supported with recipient rule" : native.reasons.join(" ")}`, native.supported ? "ok" : "warn");
  log(`Token per period: ${erc20.supported ? "supported with recipient rule" : erc20.reasons.join(" ")}`, erc20.supported ? "ok" : "warn");
}

async function createSessionKey(): Promise<void> {
  if (state.session && !confirm("Replace the current session key? Permissions granted to the old key stop working for this page.")) return;
  state.session = await keyStore.create(state.account!, NETWORK.chainId);
  log(`Session key created: ${state.session.address}. It is stored encrypted in this browser and never shown.`, "ok");
  await refreshSessionBalance();
}

async function deleteSessionKey(): Promise<void> {
  if ((state.sessionBalance ?? 0n) > 0n && confirm(`The session key still holds ${formatEther(state.sessionBalance!)} ETH. Send it back to your account first?`)) await returnGasMoney();
  if (!confirm("Delete the session key? Permissions granted to it become unusable.")) return;
  await keyStore.remove(state.account!, NETWORK.chainId);
  state.session = null;
  state.sessionBalance = null;
  log("Session key deleted.", "info");
}

async function returnGasMoney(): Promise<void> {
  const result = await redeemer.returnGasMoney(state.session!.signer, state.account!);
  if (!result) log("The session key holds too little to pay the fee for sending it back.", "warn");
  else log(`Sent ${formatEther(result.amount)} ETH from the session key back to your account: ${result.hash}`, "ok");
  await refreshSessionBalance();
}

async function fundSession(): Promise<void> {
  const has = state.sessionBalance ?? 0n;
  if (has >= parseEther(FUND_AMOUNT) && !confirm(`The session key already holds ${formatEther(has)} ETH for gas. Send ${FUND_AMOUNT} ETH more?`)) return;
  const hash = (await state.provider!.request({
    method: "eth_sendTransaction",
    params: [{ from: state.account, to: state.session!.address, value: `0x${parseEther(FUND_AMOUNT).toString(16)}` }],
  })) as string;
  log(`Gas money sent to the session key: ${hash}`, "info");
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    await refreshSessionBalance();
    if ((state.sessionBalance ?? 0n) > 0n) break;
  }
  log(`Session key balance: ${state.sessionBalance === null ? "?" : formatEther(state.sessionBalance)} ETH`, "ok");
}

async function askPermission(): Promise<void> {
  const form = $("request");
  const value = (name: string) => (form.querySelector(`[name="${name}"]`) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement).value;
  const asset: GrantAsset = value("asset") === "USDC" && USDC ? { kind: "erc20", token: USDC.address as Address } : { kind: "native" };
  const payees = value("payees")
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((p) => {
      // error-message-ok: development lab, read by developers only
      if (!/^0x[0-9a-fA-F]{40}$/.test(p)) throw new Error(`Not an address: ${p}`);
      return p as Address;
    });
  // error-message-ok: development lab, read by developers only
  if (payees.length === 0) throw new Error("Type at least one recipient address.");
  const latest = (await state.provider!.request({ method: "eth_getBlockByNumber", params: ["latest", false] })) as { timestamp: string };
  const start = Number.parseInt(latest.timestamp, 16);
  const request: GrantRequest = {
    chainId: NETWORK.chainId,
    account: state.account!,
    sessionAccount: state.session!.address,
    asset,
    periodAmount: parseAmount(asset, value("amount")),
    periodSeconds: Number(value("period")),
    startTime: start,
    expiry: start + Math.round(Number(value("days")) * 86400),
    payees,
  };
  const problems = validateGrantRequest(request);
  if (problems.length > 0) throw new Error(problems.join(" "));
  // error-message-ok: development lab, read by developers only
  log("Opening MetaMask's permission screen…", "info");
  const includeFrom = (form.querySelector('[name="from"]') as HTMLInputElement).checked;
  log(`Request: ${includeFrom ? `account ${short(request.account)} named` : "account left to MetaMask"}, session key ${short(request.sessionAccount)}, ${request.payees.length} recipient(s).`, "info");
  let answer: Awaited<ReturnType<typeof requestPermission>>;
  try {
    answer = await requestPermission(state.provider!, request, JUSTIFICATION, { includeFrom });
  } catch (err) {
    // MetaMask upgrades the account first; a failed upgrade surfaces here as a vague error.
    await refreshWallet().catch(() => undefined);
    const kind = accountKind(state.accountCode);
    log(`After the failed request your account is: ${kind.text}. If it is not a MetaMask smart account, check MetaMask's Activity for a failed "upgrade" transaction.`, "warn");
    throw err;
  }
  state.lastAnswer = answer.raw;
  await refreshWallet(); // MetaMask may have upgraded the account to a smart account just now
  const verified = verifyGrant(request, answer.response, FW);
  if (!verified.ok) {
    for (const p of verified.problems) log(`Permission refused by the app: ${p}`, "bad");
    log("The app will not use this permission. Revoke it in MetaMask (menu → Permissions) or from the raw answer below.", "warn");
    return;
  }
  for (const n of verified.notes) log(n, "warn");
  state.grants.unshift({ grant: verified.grant, request, createdAt: Date.now(), notes: verified.notes });
  saveGrants();
  log(`Permission granted and checked: ${amountText(verified.grant.asset, verified.grant.periodAmount)} per ${periodName(verified.grant.periodSeconds)}.`, "ok");
  await refreshGrant(verified.grant);
}

async function loadFromMetaMask(): Promise<void> {
  const { raw, responses, unreadable } = await getGrantedPermissions(state.provider!);
  state.lastAnswer = raw;
  const known = new Set(state.grants.map((g) => g.grant.delegationHash));
  const mine = responses.filter((r) => state.session && r.to.toLowerCase() === state.session.address.toLowerCase());
  log(`MetaMask lists ${responses.length} permission(s) (${unreadable} unreadable); ${mine.length} for this session key; ${mine.filter((r) => known.has(r.delegationHash)).length} already on this page. Raw answer shown below.`, "info");
}

async function refreshGrant(grant: Grant): Promise<void> {
  try {
    state.chainState.set(grant.delegationHash, await redeemer.state(grant));
  } catch (err) {
    state.chainState.set(grant.delegationHash, errorText(err));
  }
}

async function pay(stored: StoredGrant, mode: "normal" | "over" | "stranger", opts: { skipSimulation?: boolean } = {}): Promise<void> {
  const { grant } = stored;
  const box = document.querySelector(`[data-grant="${grant.delegationHash}"]`)!;
  const toInput = (box.querySelector('[name="to"]') as HTMLInputElement).value.trim();
  const amountInput = (box.querySelector('[name="amount"]') as HTMLInputElement).value.trim();
  const chain = state.chainState.get(grant.delegationHash);
  const available = typeof chain === "object" ? chain.available : grant.periodAmount;
  const to = (mode === "stranger" ? randomAddress() : toInput) as Address;
  // error-message-ok: development lab, read by developers only
  if (!/^0x[0-9a-fA-F]{40}$/.test(to)) throw new Error("Type a recipient address.");
  const amount = mode === "over" ? available + 1n : parseAmount(grant.asset, amountInput || "0");
  // error-message-ok: development lab, read by developers only
  const label = mode === "over" ? "Over the limit" : mode === "stranger" ? "Unlisted recipient" : "Payment";
  const covered = grantCovers(grant, { asset: grant.asset, to, amount }, Math.floor(Date.now() / 1000));
  if (mode === "normal" && covered.length > 0) log(`${label}: the app's own check says no (${covered.join(" ")}). Sending to the contracts anyway to show they refuse too.`, "warn");
  log(`${label}: ${amountText(grant.asset, amount)} to ${short(to)}${opts.skipSimulation ? " (no simulation, real transaction)" : ""}…`, "info");
  const execution = grant.asset.kind === "native" ? nativeTransferExecution(to, amount) : erc20TransferExecution(grant.asset.token, to, amount);
  const before = grant.asset.kind === "native" ? await redeemer.balance(to) : await redeemer.tokenBalance(grant.asset.token, to);
  const outcome = await redeemer.redeem(state.session!.signer, grant, execution, opts);
  if (outcome.status === "refused") log(`${label} refused before sending: ${outcome.reason}`, mode === "normal" ? "bad" : "ok");
  else if (outcome.status === "reverted") log(`${label} sent and reverted on-chain (as the contracts should): ${outcome.hash}`, mode === "normal" ? "bad" : "ok");
  else {
    const after = grant.asset.kind === "native" ? await redeemer.balance(to) : await redeemer.tokenBalance(grant.asset.token, to);
    log(`${label} confirmed in block ${outcome.blockNumber} (gas ${outcome.gasUsed}). Recipient received ${amountText(grant.asset, after - before)}. Tx ${outcome.hash}`, mode === "normal" ? "ok" : "bad");
  }
  await Promise.all([refreshGrant(grant), refreshSessionBalance()]);
}

async function revoke(stored: StoredGrant): Promise<void> {
  const delegation = decodeContext(stored.grant.context).delegations[0]!;
  if (!confirm("Your wallet will send one transaction that disables this permission for good. Continue?")) return;
  const hash = (await state.provider!.request({
    method: "eth_sendTransaction",
    params: [{ from: state.account, to: stored.grant.delegationManager, data: disableDelegationCalldata(delegation) }],
  })) as string;
  log(`Revocation sent from your wallet: ${hash}. Waiting for it to be mined…`, "info");
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    await refreshGrant(stored.grant);
    const s = state.chainState.get(stored.grant.delegationHash);
    if (typeof s === "object" && s.revoked) break;
  }
  const s = state.chainState.get(stored.grant.delegationHash);
  log(typeof s === "object" && s.revoked ? "Permission revoked on-chain." : "Not revoked yet; refresh in a moment.", typeof s === "object" && s.revoked ? "ok" : "warn");
}

function download(stored: StoredGrant): void {
  const delegation = decodeContext(stored.grant.context).delegations[0]!;
  const doc = {
    what: "A permission you granted to an app's session key (MetaMask Advanced Permissions / Delegation Framework v1.3.0).",
    howToRevokeWithoutTheApp: [
      "MetaMask: menu → Permissions → this site → revoke.",
      `Or from any wallet or a block explorer: call disableDelegation(delegation) on DelegationManager ${stored.grant.delegationManager} from your own account, with the delegation below.`,
    ],
    chainId: stored.grant.chainId,
    delegationManager: stored.grant.delegationManager,
    delegationHash: stored.grant.delegationHash,
    delegation,
  };
  const url = URL.createObjectURL(new Blob([toJson(doc, 2)], { type: "application/json" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: `permission-${stored.grant.delegationHash.slice(0, 10)}.json` });
  a.click();
  URL.revokeObjectURL(url);
}

function forget(stored: StoredGrant): void {
  if (!confirm("Remove this permission from this page? It stays valid on-chain until it ends or you revoke it.")) return;
  state.grants = state.grants.filter((g) => g !== stored);
  saveGrants();
}

function randomAddress(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  return `0x${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/* ------------------------------------------------------------------ render */

function render(): void {
  const dis = state.busy ? "disabled" : "";
  const connected = !!state.account;
  const ready = connected && onRightChain();

  $("network").innerHTML = `
    <h2>1. Network</h2>
    <dl class="kv">
      <dt>App network</dt><dd>${esc(NETWORK.name)} (chain ${NETWORK.chainId})</dd>
      <dt>App RPC</dt><dd><code>${esc(RPC_URL || "none")}</code>${RPC_IS_DEFAULT_PUBLIC ? ' <span class="warn">the chat server uses a public node (a third party sees the session key\'s transactions and reads; with LLM_PROXY_URL set it sees the proxy\'s address, not yours); set network.rpc_url to use your own</span>' : ""}</dd>
      <dt>DelegationManager</dt><dd><code>${esc(FW.delegationManager)}</code> (v${esc(FW.version)}, pinned)</dd>
    </dl>`;

  const kind = accountKind(state.accountCode);
  $("wallet").innerHTML = `
    <h2>2. MetaMask</h2>
    ${
      connected
        ? `<dl class="kv">
            <dt>Account</dt><dd><code>${esc(state.account)}</code></dd>
            <dt>Wallet network</dt><dd class="${onRightChain() ? "ok" : "bad"}">chain ${esc(state.walletChainId)}${onRightChain() ? "" : ` (switch to ${esc(NETWORK.name)})`}</dd>
            <dt>MetaMask version</dt><dd>${esc(state.clientVersion)} <span class="muted">(Advanced Permissions need 13.23.0 or later)</span></dd>
            <dt>Account type</dt><dd class="${kind.cls}">${esc(kind.text)}</dd>
          </dl>
          <div class="row"><button data-act="refresh" ${dis}>Refresh</button>${onRightChain() ? "" : `<button data-act="switch" class="primary" ${dis}>Switch to ${esc(NETWORK.name)}</button>`}</div>`
        : `<div class="row"><button data-act="connect" class="primary" ${dis}>Connect MetaMask</button></div>`
    }`;

  const sup = state.supported;
  const row = (type: "native-token-periodic" | "erc20-token-periodic") => {
    if (!sup) return "";
    const c = checkSupport(sup, type, NETWORK.chainId);
    const info = sup[type];
    return `<dt>${type}</dt><dd class="${c.supported ? "ok" : "warn"}">${info ? `chains ${esc(info.chainIds.join(", "))}; rules ${esc(info.ruleTypes.join(", ") || "none")}` : "not offered"}${c.supported ? " ✓" : ` — ${esc(c.reasons.join(" "))}`}</dd>`;
  };
  $("support").innerHTML = `
    <h2>3. What MetaMask supports</h2>
    <p class="sub">Answers the open question: does MetaMask accept a recipient ("payee") rule on per-period permissions?</p>
    <div class="row"><button data-act="support" ${ready ? "" : "disabled"} ${dis}>Ask MetaMask</button></div>
    ${sup ? `<dl class="kv" style="margin-top:8px">${row("native-token-periodic")}${row("erc20-token-periodic")}</dl><details><summary>Raw answer</summary><pre>${esc(toJson(state.supportedRaw, 2))}</pre></details>` : ""}`;

  $("session").innerHTML = `
    <h2>4. Session key</h2>
    <p class="sub">Made and encrypted in this browser. Holds only gas money. Can spend your funds only inside a permission you grant below.</p>
    ${
      state.session
        ? `<dl class="kv"><dt>Address</dt><dd><code>${esc(state.session.address)}</code></dd><dt>Gas balance</dt><dd class="${(state.sessionBalance ?? 0n) > 0n ? "ok" : "warn"}">${state.sessionBalance === null ? "?" : esc(formatEther(state.sessionBalance))} ETH</dd></dl>
           <div class="row"><button data-act="fund" class="primary" ${ready ? "" : "disabled"} ${dis}>Send ${FUND_AMOUNT} ETH for gas (MetaMask confirms)</button><button data-act="key-refresh" ${dis}>Refresh balance</button><button data-act="key-return" ${ready && (state.sessionBalance ?? 0n) > 0n ? "" : "disabled"} ${dis}>Send gas money back to my account</button><button data-act="key-new" ${ready ? "" : "disabled"} ${dis}>New key</button><button data-act="key-delete" class="danger" ${dis}>Delete key</button></div>`
        : `<div class="row"><button data-act="key-new" class="primary" ${ready ? "" : "disabled"} ${dis}>Create session key</button></div>`
    }`;

  // Keep what the user typed in the request form across renders.
  const old = $("request").querySelector("form");
  const prev = old ? Object.fromEntries(new FormData(old).entries()) : {};
  const prevFrom = old ? (old.querySelector('[name="from"]') as HTMLInputElement).checked : false;
  const v = (k: string, d: string) => esc(typeof prev[k] === "string" ? prev[k] : d);
  $("request").innerHTML = `
    <h2>5. Ask for a permission</h2>
    <p class="sub">MetaMask shows its own screen with these terms. The app then checks what MetaMask signed and refuses anything wider than this.</p>
    <form onsubmit="return false">
      <div class="grid">
        <div><label>Asset</label><select name="asset"><option value="ETH">ETH</option>${USDC ? `<option value="USDC" ${prev.asset === "USDC" ? "selected" : ""}>USDC (one recipient only)</option>` : ""}</select></div>
        <div><label>Amount per period</label><input name="amount" value="${v("amount", "0.001")}" /></div>
        <div><label>Period</label><select name="period"><option value="86400">day</option><option value="604800" ${prev.period === "604800" ? "selected" : ""}>week</option></select></div>
        <div><label>Ends in (days)</label><input name="days" value="${v("days", "1")}" /></div>
      </div>
      <label>Recipients (addresses, one per line)</label>
      <label><input type="checkbox" name="from" ${prevFrom ? "checked" : ""} /> Name the account in the request (<code>from</code>); unticked, MetaMask picks it and the app checks it is the connected one</label>
      <textarea name="payees" placeholder="0x… (use fresh test addresses, not Anvil dev accounts: on Sepolia those are controlled by sweeper contracts)">${v("payees", "")}</textarea>
      ${contacts().length ? `<div class="row"><span class="sub">Add a contact:</span>${contacts().map((c) => `<button data-act="add-payee" data-address="${esc(c.address)}" ${dis}>${esc(c.name)}</button>`).join("")}</div>` : '<p class="sub">No contacts yet: add them in the chat page\'s Contacts panel.</p>'}
      <div class="row"><button data-act="request" class="primary" ${ready && state.session ? "" : "disabled"} ${dis}>Ask MetaMask for this permission</button><button data-act="granted" ${ready ? "" : "disabled"} ${dis}>List permissions MetaMask holds</button></div>
    </form>
    ${state.lastAnswer !== null ? `<details><summary>Last raw answer from MetaMask</summary><pre>${esc(toJson(state.lastAnswer, 2))}</pre></details>` : ""}`;

  // Keep the recipient and amount the user typed in each permission's payment row.
  const typed = new Map<string, { to: string; amount: string }>();
  for (const box of document.querySelectorAll<HTMLElement>("[data-grant]")) {
    typed.set(box.dataset.grant!, {
      to: (box.querySelector('[name="to"]') as HTMLInputElement).value,
      amount: (box.querySelector('[name="amount"]') as HTMLInputElement).value,
    });
  }
  $("grants").innerHTML = `
    <h2>6. Your permissions</h2>
    <datalist id="lab-contacts">${contacts().map((c) => `<option value="${esc(c.address)}">${esc(c.name)}</option>`).join("")}</datalist>
    ${state.grants.length === 0 ? '<p class="sub">None yet.</p>' : ""}
    ${state.grants.map((g) => grantHtml(g, dis, ready)).join("")}`;
  for (const box of document.querySelectorAll<HTMLElement>("[data-grant]")) {
    const t = typed.get(box.dataset.grant!);
    if (!t) continue;
    (box.querySelector('[name="to"]') as HTMLInputElement).value = t.to;
    (box.querySelector('[name="amount"]') as HTMLInputElement).value = t.amount;
  }
}

function grantHtml(stored: StoredGrant, dis: string, ready: boolean): string {
  const { grant } = stored;
  const s = state.chainState.get(grant.delegationHash);
  const nowS = Math.floor(Date.now() / 1000);
  const usable = !!state.session && state.session.address.toLowerCase() === grant.sessionAccount.toLowerCase();
  const chain =
    s === undefined
      ? '<span class="muted">not read yet</span>'
      : typeof s === "string"
        ? `<span class="bad">${esc(s)}</span>`
        : `<span class="${s.revoked || s.paused || !s.accountUpgraded || s.codeMismatches.length ? "bad" : "ok"}">${s.revoked ? "revoked" : s.paused ? "paused by DelegationManager owner" : "active"}; ${esc(amountText(grant.asset, s.available))} left this period${s.accountUpgraded ? "" : "; account not upgraded"}${s.codeMismatches.length ? `; code mismatch at ${esc(s.codeMismatches.join(", "))}` : ""}</span>`;
  const btn = (act: string, text: string, cls = "") => `<button data-act="${act}" data-hash="${esc(grant.delegationHash)}" class="${cls}" ${ready && usable ? "" : "disabled"} ${dis}>${text}</button>`;
  return `
    <div class="grant" data-grant="${esc(grant.delegationHash)}">
      <dl class="kv">
        <dt>Limit</dt><dd>${esc(amountText(grant.asset, grant.periodAmount))} per ${esc(periodName(grant.periodSeconds))} (${esc(assetLabel(grant.asset))})</dd>
        <dt>Recipients</dt><dd>${grant.payees.length ? grant.payees.map((p) => `<code>${esc(p)}</code>`).join("<br>") : '<span class="warn">anyone</span>'}</dd>
        <dt>Valid</dt><dd>${esc(new Date(grant.startTime * 1000).toLocaleString())} → ${esc(new Date(grant.expiry * 1000).toLocaleString())}${nowS >= grant.expiry ? ' <span class="bad">(ended)</span>' : ""}</dd>
        <dt>Session key</dt><dd><code>${esc(grant.sessionAccount)}</code>${usable ? "" : ' <span class="warn">(not this browser\'s current key)</span>'}</dd>
        <dt>On-chain</dt><dd>${chain}</dd>
        <dt>Delegation hash</dt><dd><code>${esc(grant.delegationHash)}</code></dd>
        ${stored.notes.length ? `<dt>Notes</dt><dd class="warn">${stored.notes.map(esc).join("<br>")}</dd>` : ""}
      </dl>
      <div class="row">
        <input name="to" list="lab-contacts" placeholder="recipient 0x… or pick a contact" value="${esc(grant.payees[0] ?? "")}" style="flex:2;min-width:260px" />
        <input name="amount" placeholder="amount" value="${esc(grant.asset.kind === "native" ? "0.0001" : "0.01")}" style="width:110px" />
        ${btn("pay", "Pay automatically", "primary")}
      </div>
      <div class="row">
        ${btn("pay-over", "Try: over the limit")}
        ${btn("pay-stranger", "Try: unlisted recipient")}
        ${btn("pay-raw", "Try: over the limit, really send (costs gas)")}
        <button data-act="state" data-hash="${esc(grant.delegationHash)}" ${dis}>Refresh on-chain state</button>
      </div>
      <div class="row">
        <button data-act="revoke" data-hash="${esc(grant.delegationHash)}" class="danger" ${ready ? "" : "disabled"} ${dis}>Revoke from this wallet</button>
        <button data-act="download" data-hash="${esc(grant.delegationHash)}" ${dis}>Download (for revoking without this app)</button>
        <button data-act="forget" data-hash="${esc(grant.delegationHash)}" ${dis}>Forget on this page</button>
      </div>
    </div>`;
}

/* ------------------------------------------------------------------ events */

document.addEventListener("click", (ev) => {
  const el = (ev.target as HTMLElement).closest("button[data-act]") as HTMLButtonElement | null;
  if (!el || el.disabled) return;
  const act = el.dataset.act!;
  if (act === "add-payee") {
    // Fills the request form only; MetaMask still shows the final terms.
    const box = document.querySelector<HTMLTextAreaElement>('[name="payees"]');
    const address = el.dataset.address ?? "";
    if (box && address && !box.value.toLowerCase().includes(address.toLowerCase())) box.value = box.value.trim() ? `${box.value.trim()}\n${address}` : address;
    return;
  }
  const stored = state.grants.find((g) => g.grant.delegationHash === el.dataset.hash);
  const actions: Record<string, () => Promise<void>> = {
    connect,
    refresh: refreshWallet,
    switch: switchNetwork,
    support: askSupport,
    "key-new": createSessionKey,
    "key-delete": deleteSessionKey,
    "key-refresh": refreshSessionBalance,
    "key-return": returnGasMoney,
    fund: fundSession,
    request: askPermission,
    granted: loadFromMetaMask,
    pay: () => pay(stored!, "normal"),
    "pay-over": () => pay(stored!, "over"),
    "pay-stranger": () => pay(stored!, "stranger"),
    "pay-raw": () => pay(stored!, "over", { skipSimulation: true }),
    state: () => refreshGrant(stored!.grant),
    revoke: () => revoke(stored!),
    download: async () => download(stored!),
    forget: async () => forget(stored!),
  };
  const fn = actions[act];
  if (fn) void guarded(el.textContent ?? act, fn);
});

state.grants = loadGrants();
if (!RPC_URL) log("No RPC configured for this network; set VITE_RPC_URL.", "bad");
render();
void Promise.all(state.grants.map((g) => refreshGrant(g.grant))).then(render);
