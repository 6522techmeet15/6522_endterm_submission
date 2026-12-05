import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon, type IconName } from "@/components/ui/icon";
import { KeyValues } from "@/components/ui/key-values";
import { toFunctionSelector } from "viem";
import { NETWORK_DATA } from "#packages/shared/config/network-data.js";
import { chainChecks, type CheckRow, type LightClientState } from "@/lib/chain-checks";
import { CHAT_SERVER_ORIGIN, CHAT_TOKEN, NETWORK, TOKENS } from "@/lib/config";
import { netLog, type NetEntry, type PollTarget, type ServerInfo } from "@/lib/net-log";
import { cx } from "@/lib/utils";
import { useChanges } from "@/providers/services-provider";
import { READER_TOKEN, READER_URL } from "@/features/documents/lib/documents";
import { seconds } from "@/features/chat/lib/turn-flow";
import { ReceiptView } from "./background-view";
import { Code, pretty, Section } from "./flow-inspector";

const TARGETS: PollTarget[] = [
  { name: "Chat server", origin: CHAT_SERVER_ORIGIN, tokenHeader: "X-Chat-Token", token: CHAT_TOKEN },
  ...(READER_URL ? [{ name: "Document reader" as const, origin: new URL(READER_URL).origin, tokenHeader: "X-Reader-Token", token: READER_TOKEN }] : []),
];

const time = (at: number) => {
  const d = new Date(at);
  return `${d.toLocaleTimeString(undefined, { hour12: false })}.${String(d.getMilliseconds()).padStart(3, "0")}`;
};
const path = (url: string) => {
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}`;
  } catch {
    return url;
  }
};
const failed = (e: NetEntry) => !!e.error || (e.status !== undefined && e.status >= 400);
/** Who sent a request and who got it, as graph nodes. */
const from = (e: NetEntry) => (e.dir === "in" ? (e.client ?? "?") : e.source);
const to = (e: NetEntry) => (e.dir === "in" ? e.source : e.service);

/** Polls the servers' network logs every 2 s while the Agent communication tab is open. */
export function usePolling() {
  useEffect(() => {
    let alive = true;
    const tick = () => alive && void netLog.poll(TARGETS);
    tick();
    const id = setInterval(tick, 2000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);
}

type MapNode = { id: string; icon: IconName; title: string; lines: string[]; count: number; bad: number };

/** The machines and services seen, left to right: the page and wallet, this computer's servers, the outside. */
function mapOf(entries: readonly NetEntry[], servers: Map<string, ServerInfo>): MapNode[][] {
  const group = (pick: (e: NetEntry) => boolean) => entries.filter(pick);
  const node = (id: string, icon: IconName, title: string, lines: string[], list: NetEntry[]): MapNode => ({ id, icon, title, lines, count: list.length, bad: list.filter(failed).length });
  const left = [
    node("Page", "network", "This page (browser)", [location.origin], group((e) => e.source === "Page")),
    node("Wallet", "wallet", "Wallet", ["EIP-1193: the browser wallet or a phone wallet"], group((e) => e.source === "Wallet")),
  ];
  const mid = TARGETS.map((t) => {
    const s = servers.get(t.name);
    const egress = s?.egress;
    const tor = egress?.tor;
    return node(
      t.name,
      t.name === "Chat server" ? "layers" : "paperclip",
      t.name,
      [
        s?.address ? `listens on ${s.address}${s.pid ? ` · pid ${s.pid}` : ""}` : new URL(t.origin).host,
        ...(s?.error ? [`not read: ${s.error}`] : []),
        ...(egress?.route ? [`outside traffic: ${egress.route}${egress.went_direct ? " (some requests went directly, as you allowed)" : ""}`] : []),
        ...(tor ? [`Tor: ${tor.is_tor ? "yes" : "NO"} · sites see ${tor.exit_ip ?? "?"}`] : []),
      ],
      group((e) => e.source === t.name || (e.source === "Page" && e.service === t.name)),
    );
  });
  const outside = new Map<string, NetEntry[]>();
  for (const e of entries) {
    if (e.dir !== "out" || e.source === "Wallet") continue;
    if (TARGETS.some((t) => t.name === e.service)) continue;
    const key = `${e.service}`;
    outside.set(key, [...(outside.get(key) ?? []), e]);
  }
  const right = [...outside].map(([service, list]) => {
    const hosts = [...new Set(list.map((e) => e.host).filter(Boolean))];
    const peers = [...new Set(list.map((e) => e.peer).filter(Boolean))];
    const routes = [...new Set(list.map((e) => e.route).filter(Boolean))];
    const by = [...new Set(list.map((e) => e.source))];
    return node(service, "target", service, [`${hosts.join(", ")}`, ...(peers.length ? [`connected to ${peers.join(", ")}`] : []), ...(routes.length ? [`route: ${routes.join(", ")}`] : []), `from ${by.join(", ")}`], list);
  });
  const m = servers.get("Chat server")?.model;
  if (m?.provider) {
    right.unshift(
      node(
        "model",
        "network",
        `Chat model: ${m.model ?? "?"}`,
        [
          `${m.provider} · ${m.company ?? "?"}${m.via ? ` via ${m.via}` : ""} · route ${m.route ?? "?"}`,
          ...(m.base_url ? [m.base_url] : []),
          ...(m.own_process ? ["runs as its own process (the claude CLI): its connections are not visible here"] : []),
        ],
        [],
      ),
    );
  }
  return [left, mid, right];
}

function MapView({ columns, focus, onFocus }: { columns: MapNode[][]; focus: string | null; onFocus: (id: string | null) => void }) {
  return (
    <div className="grid gap-3 rounded-xl border border-hair bg-sheet p-3 md:grid-cols-[1fr_auto_1fr_auto_1.4fr]">
      {columns.map((col, c) => (
        <div key={c} className="contents">
          {c > 0 && (
            <div className="hidden items-center md:flex" aria-hidden="true">
              <div className="h-px w-6 bg-hair" />
              <div className="-ml-1.5 size-1.5 rotate-45 border-t border-r border-hair" />
            </div>
          )}
          <div className="grid content-start gap-2">
            <p className="text-[11px] text-ink-3">{["In the browser", "On this computer", "Outside (and the local chain / models)"][c]}</p>
            {col.length ? (
              col.map((n) => (
                <button
                  key={n.id}
                  type="button"
                  aria-pressed={focus === n.id}
                  onClick={() => onFocus(focus === n.id ? null : n.id)}
                  className={cx(
                    "grid gap-0.5 rounded-lg border bg-sheet px-2.5 py-2 text-left hover:border-ink-3",
                    n.bad ? "border-coral/30" : "border-hair",
                    focus === n.id && "ring-2 ring-jade ring-offset-2 ring-offset-sheet",
                  )}
                >
                  <span className="flex items-center gap-1.5">
                    <Icon name={n.icon} className="size-3.5 shrink-0 text-jade" />
                    <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{n.title}</span>
                    <span className={cx("text-[11px] tabular-nums", n.bad ? "text-coral" : "text-ink-3")}>
                      {n.count}
                      {n.bad ? ` · ${n.bad} failed` : ""}
                    </span>
                  </span>
                  {n.lines.map((l, i) => (
                    <span key={i} className="font-mono text-[11px] text-ink-2 [overflow-wrap:anywhere]">
                      {l}
                    </span>
                  ))}
                </button>
              ))
            ) : (
              <p className="text-xs text-ink-3">Nothing yet.</p>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

const READS: Record<string, string> = {
  eth_call: "contract read (ENS, price, token)",
  eth_getCode: "is it a contract?",
  eth_getBalance: "balance",
  eth_chainId: "network (chain ID)",
};

/** Calls the page makes in payment checks, by selector: ENS, the price feed, tokens, swaps. */
const CALLS: ReadonlyMap<string, string> = new Map(
  [
    "resolver(bytes32)",
    "owner(bytes32)",
    "addr(bytes32)",
    "addr(bytes32,uint256)",
    "name(bytes32)",
    "text(bytes32,string)",
    "contenthash(bytes32)",
    "resolve(bytes,bytes)",
    "reverse(bytes)",
    "supportsInterface(bytes4)",
    "latestRoundData()",
    "decimals()",
    "symbol()",
    "name()",
    "balanceOf(address)",
    "allowance(address,address)",
    "totalSupply()",
    "getPool(address,address,uint24)",
    "slot0()",
    "quoteExactInputSingle((address,address,uint256,uint24,uint160))",
    "quoteExactOutputSingle((address,address,uint256,uint24,uint160))",
    "getDelegationHash((address,address,bytes32,(address,bytes,bytes)[],uint256,bytes))",
    "disabledDelegations(bytes32)",
  ].map((sig) => [toFunctionSelector(`function ${sig}`), sig.slice(0, sig.indexOf("("))]),
);

const short = (a: string) => (a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

/** The address or contract a check read, named when it is a known one (ENS, the price feed, a token). */
function addressName(address: string): string {
  const a = address.toLowerCase();
  const data = NETWORK_DATA[NETWORK.key];
  if (data?.ens?.registry.toLowerCase() === a) return "ENS registry";
  if (data?.priceFeed?.ethUsd.toLowerCase() === a) return `Chainlink ${data.priceFeed.description}`;
  const token = TOKENS.find((t) => t.address.toLowerCase() === a);
  if (token) return `${token.symbol} token`;
  if (data?.uniswap && Object.entries(data.uniswap).some(([, v]) => typeof v === "string" && v.toLowerCase() === a)) return `Uniswap ${short(address)}`;
  return short(address);
}

/** What one check asked about: "ENS registry · resolver()", "0xd8dA…6045", "USDC token · balanceOf()". */
function what(c: CheckRow): string {
  if (c.method === "eth_chainId") return "which network the node is on";
  if (!c.target) return "";
  const name = addressName(c.target);
  if (c.method !== "eth_call") return name;
  const fn = c.selector ? (CALLS.get(c.selector) ?? `call ${c.selector}`) : "call";
  return `${name} · ${fn}()`;
}

const blockNo = (hex: string | null | undefined) => (hex ? `block ${BigInt(hex).toLocaleString("en-US")}` : "");

function lightClientLine(s: LightClientState): { text: string; ok: boolean | null } {
  switch (s.state) {
    case "off":
      return { text: `off (${s.reason}): payment checks use the relay node as the second node`, ok: null };
    case "syncing":
      return { text: `syncing, started ${time(s.since)}: payment checks use the relay node until it is ready`, ok: null };
    case "synced":
      return { text: `running · synced in ${seconds(s.syncMs)} at ${time(s.at)} · headers checked against the sync committee's signatures`, ok: true };
    case "failed":
      return { text: `could not start (${s.reason}) at ${time(s.at)}: payment checks use the relay node`, ok: false };
  }
}

/** Helios's state, the block it has verified, and each two-node check of a payment read. */
function ChainChecksPanel() {
  useChanges(chainChecks.changes);
  const light = lightClientLine(chainChecks.lightClient);
  const head = chainChecks.head;
  const checks = [...chainChecks.checks].reverse();
  return (
    <section aria-label="Payment checks" className="grid gap-2 rounded-xl border border-hair bg-sheet p-3">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <h3 className="text-[13px] font-medium">Payment checks</h3>
        <span className="text-[11px] text-ink-3">
          every read a payment depends on is asked of MetaMask&apos;s node and a second node at the same block, and must agree
        </span>
      </div>
      <p className="font-mono text-[11px] [overflow-wrap:anywhere]">
        <span className="text-ink-3">Light client (Helios): </span>
        <span className={cx(light.ok === true && "text-jade", light.ok === false && "text-coral", light.ok === null && "text-ink-2")}>{light.text}</span>
      </p>
      {head && (
        <p className="font-mono text-[11px] text-ink-2">
          <span className="text-ink-3">Verified head: </span>
          {blockNo(head.block)}{" "}
          {head.tag === "finalized" ? "(finalized: the light client's latest block is more than 60 s old, so checks use the finalized one)" : "(latest)"}
        </p>
      )}
      {checks.length ? (
        <div className="max-h-72 overflow-auto">
          <table className="w-full text-xs">
            <thead className="sticky top-0 bg-sheet text-left text-ink-3">
              <tr>
                {["Time", "Read", "What", "Block", "Checked against", "Result", "Took"].map((h) => (
                  <th key={h} className="px-2 py-1 font-normal">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {checks.map((c) => (
                <CheckLine key={c.key} c={c} />
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="text-xs text-ink-3">No payment checked yet. Checks run when the assistant proposes a payment.</p>
      )}
    </section>
  );
}

function CheckLine({ c }: { c: CheckRow }) {
  const bad = c.outcome === "blocked" || c.outcome === "failed";
  return (
    <tr className={cx("border-t border-hair", bad && "text-coral")}>
      <td className="px-2 py-1 font-mono whitespace-nowrap text-ink-3">{time(c.at)}</td>
      <td className="px-2 py-1 whitespace-nowrap">{READS[c.method] ?? c.method}</td>
      <td className="px-2 py-1 font-mono whitespace-nowrap" title={c.target}>
        {what(c)}
      </td>
      <td className="px-2 py-1 font-mono whitespace-nowrap">{blockNo(c.block)}</td>
      <td className="px-2 py-1 whitespace-nowrap">{c.via === "Helios" ? "Helios (verified)" : "relay node"}</td>
      <td className={cx("px-2 py-1 whitespace-nowrap", !bad && "text-jade")}>
        {c.outcome}
        {c.detail ? ` · ${c.detail}` : ""}
      </td>
      <td className="px-2 py-1 text-right whitespace-nowrap tabular-nums">{seconds(c.ms)}</td>
    </tr>
  );
}

function Row({ e, selected, onSelect }: { e: NetEntry; selected: boolean; onSelect: () => void }) {
  return (
    <tr onClick={onSelect} aria-selected={selected} className={cx("cursor-pointer border-t border-hair hover:bg-well", selected && "bg-jade-soft", failed(e) && "text-coral")}>
      <td className="px-2 py-1 font-mono whitespace-nowrap text-ink-3">{time(e.at)}</td>
      <td className="px-2 py-1 whitespace-nowrap">
        {from(e)} <span className="text-ink-3">→</span> {to(e)}
      </td>
      <td className="px-2 py-1 font-mono whitespace-nowrap">{e.method}</td>
      <td className="max-w-80 truncate px-2 py-1 font-mono" title={e.url}>
        {e.source === "Wallet" ? e.url : path(e.url)}
      </td>
      <td className="px-2 py-1 font-mono whitespace-nowrap">{e.error ? "failed" : (e.status ?? "…")}</td>
      <td className="px-2 py-1 text-right whitespace-nowrap tabular-nums">{e.ms != null ? seconds(e.ms) : ""}</td>
      <td className="px-2 py-1 font-mono whitespace-nowrap text-ink-3">{e.peer ?? e.route ?? ""}</td>
    </tr>
  );
}

/** Everything about one request: who, where, how, and the exact headers and bodies. */
export function EntryDetails({ e }: { e: NetEntry }) {
  return (
    <div className="grid gap-3">
      <KeyValues
        rows={[
          { label: "From", value: e.dir === "in" ? `${e.client ?? "?"} (client)` : e.source },
          { label: "To", value: e.dir === "in" ? `${e.source} at ${e.local ?? "?"}` : e.service },
          { label: "Request", value: `${e.method} ${e.url}`, mono: true },
          ...(e.host ? [{ label: "Host", value: e.host, mono: true }] : []),
          ...(e.peer ? [{ label: "Connected to", value: `${e.peer}${e.route && e.route !== "direct" ? " (the proxy)" : ""}`, mono: true }] : []),
          ...(e.route ? [{ label: "Route", value: e.route }] : []),
          ...(e.http ? [{ label: "Protocol", value: e.http }] : []),
          { label: "Status", value: e.error ?? String(e.status ?? "waiting") },
          ...(e.ms != null ? [{ label: "Took", value: seconds(e.ms) }] : []),
          { label: "At", value: time(e.at) },
          ...(e.request_id != null ? [{ label: "Chat request", value: `#${e.request_id} (server log)` }] : []),
        ]}
      />
      {e.txs?.map((h) => (
        <ReceiptView key={h} hash={h} />
      ))}
      {e.request_headers && (
        <Section title="Request headers" count={Object.keys(e.request_headers).length} open={false} copy={pretty(e.request_headers)}>
          <Code>{pretty(e.request_headers)}</Code>
        </Section>
      )}
      <Section title="Request body" copy={pretty(e.request_body ?? null)}>
        <Code tall>{e.request_body == null ? "(none)" : pretty(e.request_body)}</Code>
      </Section>
      {e.response_headers && (
        <Section title="Response headers" count={Object.keys(e.response_headers).length} open={false} copy={pretty(e.response_headers)}>
          <Code>{pretty(e.response_headers)}</Code>
        </Section>
      )}
      {e.dir === "out" && (
        <Section title="Response body" copy={pretty(e.response_body ?? null)}>
          <Code tall>{e.response_body === undefined ? "(not read yet)" : pretty(e.response_body)}</Code>
        </Section>
      )}
    </div>
  );
}

/** Debug mode only: every request between the page, the wallet, the servers on this computer and the outside. */
export function NetworkView() {
  useChanges(netLog.changes);
  const [focus, setFocus] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [onlyFailed, setOnlyFailed] = useState(false);
  const entries = netLog.entries;
  const columns = useMemo(() => mapOf(entries, netLog.servers), [entries]);
  const q = query.trim().toLowerCase();
  const shown = entries.filter(
    (e) =>
      (!focus || e.source === focus || e.service === focus || (focus === "Page" && e.source === "Page")) &&
      (!onlyFailed || failed(e)) &&
      (!q || `${e.service} ${e.url} ${e.peer ?? ""} ${e.client ?? ""} ${JSON.stringify(e.request_body ?? "")} ${JSON.stringify(e.response_body ?? "")}`.toLowerCase().includes(q)),
  );
  const current = entries.find((e) => e.key === selected) ?? null;
  return (
    <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
      <div className="grid min-h-0 min-w-0 flex-1 content-start gap-3 overflow-auto p-4">
        <ChainChecksPanel />
        <MapView columns={columns} focus={focus} onFocus={setFocus} />
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search hosts, paths, IPs, bodies…"
            aria-label="Search the requests"
            className="h-8 min-w-48 flex-1 rounded-lg border border-hair bg-ground px-3 text-[13px] placeholder:text-ink-3 focus:border-ink-3 focus:outline-none"
          />
          <label className="flex items-center gap-1.5 text-xs text-ink-2">
            <input type="checkbox" checked={onlyFailed} onChange={(e) => setOnlyFailed(e.target.checked)} /> Only failed
          </label>
          {focus && <Button label={`Showing ${focus} · show all`} size="sm" variant="ghost" onClick={() => setFocus(null)} />}
          <span className="text-xs text-ink-3">
            {shown.length} of {entries.length} requests
          </span>
          <Button label="Clear" size="sm" variant="ghost" icon="trash" onClick={() => netLog.clear()} />
        </div>
        {shown.length ? (
          <div className="overflow-x-auto rounded-xl border border-hair bg-sheet">
            <table className="w-full text-xs">
              <thead className="text-left text-ink-3">
                <tr>
                  {["Time", "From → to", "Method", "Path / call", "Status", "Took", "Address / route"].map((h) => (
                    <th key={h} className="px-2 py-1.5 font-normal">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {[...shown].reverse().map((e) => (
                  <Row key={e.key} e={e} selected={selected === e.key} onSelect={() => setSelected(e.key)} />
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState title="No requests yet" body="Send a message, open a document or connect the wallet: every request shows up here." />
        )}
      </div>
      {current && (
        <aside aria-label="Request details" className="max-h-[55vh] min-h-0 shrink-0 overflow-auto border-t border-hair bg-ground p-4 lg:max-h-none lg:w-[clamp(360px,38vw,560px)] lg:border-t-0 lg:border-l">
          <header className="mb-3 flex items-start gap-2">
            <h3 className="min-w-0 flex-1 font-medium [overflow-wrap:anywhere]">
              {from(current)} → {to(current)}
            </h3>
            <Button label="Close details" icon="x" variant="ghost" iconOnly onClick={() => setSelected(null)} />
          </header>
          <EntryDetails e={current} />
        </aside>
      )}
    </div>
  );
}
