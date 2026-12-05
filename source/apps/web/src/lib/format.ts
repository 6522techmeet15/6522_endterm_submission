

/**
 * Presentation helpers for chat text. Pure functions, no DOM.
 * Model output is untrusted: every input is HTML-escaped before any markup is added, and links
 * are only produced for http(s) URLs to known sites, always with their real domain shown.
 */
import { NETWORKS } from "#packages/shared/config/networks.js";

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Sites a reply may link to. Anything else is shown as text with its real domain and no link: a
 * prompt (a document, an encoded message) can make the model write a link whose address carries the
 * user's address and balance, so one click would send them to whoever wrote the prompt.
 * A host matches a listed domain or any of its subdomains. Every network's block explorer
 * (packages/contracts/networks/networks.json blockExplorerUrl) is added, so a new network's explorer
 * links work without a code change.
 */
export const KNOWN_LINK_DOMAINS: readonly string[] = [
  ...new Set([
    "etherscan.io",
    "ethereum.org",
    "metamask.io",
    "uniswap.org",
    ...Object.values(NETWORKS).flatMap((n) => (n.blockExplorerUrl ? [new URL(n.blockExplorerUrl).hostname.toLowerCase()] : [])),
  ]),
];

/** The lower-case host of an http(s) URL, or null if it does not parse. */
function hostOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

export function isKnownLinkHost(host: string): boolean {
  return KNOWN_LINK_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

const unescapeHtml = (text: string): string =>
  text.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/**
 * One markdown link, from already-escaped text and URL. Every link shows the real domain next to its
 * text, so "[Etherscan](https://evil.example)" cannot pass for Etherscan; only known sites are clickable.
 */
function linkHtml(text: string, escapedUrl: string): string {
  const host = hostOf(unescapeHtml(escapedUrl));
  if (host && isKnownLinkHost(host)) {
    return `<a href="${escapedUrl}" target="_blank" rel="noopener noreferrer">${text}</a> <span class="link-domain">(${escapeHtml(host)})</span>`;
  }
  const where = host ? escapeHtml(host) : "an unreadable address";
  return `<span class="link-blocked">${text}</span> <span class="link-domain">(link to ${where} removed: not a known site)</span>`;
}

/** Emphasis and inline code. Links are protected by placeholders first so their URLs stay intact. */
function inline(raw: string): string {
  // Split on backtick code spans. Odd indexes are code.
  return escapeHtml(raw)
    .split(/(`[^`\n]+`)/)
    .map((part, index) => {
      if (index % 2 === 1) return `<code>${part.slice(1, -1)}</code>`;
      const links: string[] = [];
      const withPlaceholders = part.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_match, text: string, url: string) => {
        links.push(linkHtml(text, url));
        return `${links.length - 1}`;
      });
      const emphasised = withPlaceholders
        .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
        .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>")
        .replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, "$1<em>$2</em>");
      return emphasised.replace(/(\d+)/g, (_match, i: string) => links[Number(i)] ?? "");
    })
    .join("");
}

const FENCE = /^```/;
const HEADING = /^(#{1,3})\s+(.*)$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const QUOTE = /^>\s?/;
const BULLET = /^\s*[-*+]\s+/;
const NUMBERED = /^\s*\d+[.)]\s+/;

function startsBlock(line: string): boolean {
  return FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || BULLET.test(line) || NUMBERED.test(line);
}

/** Renders the markdown subset chat replies use: paragraphs, headings, lists, quotes, code, links, emphasis. */
export function renderMarkdown(source: string): string {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";

    if (FENCE.test(line)) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i] ?? "")) {
        code.push(lines[i] ?? "");
        i++;
      }
      i++; // closing fence, or end of input if it was never closed
      out.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }

    if (!line.trim()) {
      i++;
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      out.push(`<h4>${inline(heading[2] ?? "")}</h4>`);
      i++;
      continue;
    }

    if (RULE.test(line)) {
      out.push("<hr>");
      i++;
      continue;
    }

    if (QUOTE.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i] ?? "")) {
        quoted.push((lines[i] ?? "").replace(QUOTE, ""));
        i++;
      }
      out.push(`<blockquote>${renderMarkdown(quoted.join("\n"))}</blockquote>`);
      continue;
    }

    if (BULLET.test(line) || NUMBERED.test(line)) {
      const ordered = NUMBERED.test(line);
      const marker = ordered ? NUMBERED : BULLET;
      const items: string[] = [];
      while (i < lines.length && marker.test(lines[i] ?? "")) {
        items.push(`<li>${inline((lines[i] ?? "").replace(marker, ""))}</li>`);
        i++;
      }
      out.push(ordered ? `<ol>${items.join("")}</ol>` : `<ul>${items.join("")}</ul>`);
      continue;
    }

    // Paragraph: consume at least this line, then any following plain lines.
    const paragraph: string[] = [line];
    i++;
    while (i < lines.length && (lines[i] ?? "").trim() && !startsBlock(lines[i] ?? "")) {
      paragraph.push(lines[i] ?? "");
      i++;
    }
    out.push(`<p>${paragraph.map(inline).join("<br>")}</p>`);
  }
  return out.join("");
}

/** "just now", "5 min ago", "3 h ago", "yesterday", or a short date. */
export function timeAgo(timestamp: number, now: number = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  if (hours < 48) return "yesterday";
  return new Date(timestamp).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** 0x7099…79C8 style label. Returns the input unchanged if it is not a 0x address. */
export function shortAddress(address: string): string {
  return /^0x[0-9a-fA-F]{40}$/.test(address) ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

/** "1 Dec", with the year when it is not this year. */
export function shortDate(ms: number, now = new Date()): string {
  const d = new Date(ms);
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", ...(d.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}) });
}

/** "6:42 pm" in the user's own clock. */
export const clockTime = (ms: number): string => new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

/** The heading of a day in a list: "Today", "Yesterday", "20 November" (with the year when it is not this year). */
export function dayName(ms: number, now = new Date()): string {
  const d = new Date(ms);
  const midnight = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((midnight(now) - midnight(d)) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return d.toLocaleDateString(undefined, { day: "numeric", month: "long", ...(d.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}) });
}
