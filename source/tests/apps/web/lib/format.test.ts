import { describe, expect, it } from "vitest";
import { renderMarkdown, timeAgo } from "@/lib/format";

describe("renderMarkdown", () => {
  it("escapes raw HTML so model output cannot inject markup", () => {
    const html = renderMarkdown('<img src=x onerror=alert(1)> and <script>alert(2)</script>');
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
    expect(html).toContain("&lt;img");
  });

  it("does not turn a javascript: link into an anchor", () => {
    const html = renderMarkdown("[click me](javascript:alert(1))");
    expect(html).not.toContain("href");
    expect(html).not.toContain("<a");
  });

  it("keeps an https link to a known site, marks it noopener noreferrer and shows its domain", () => {
    const html = renderMarkdown("see [the docs](https://docs.metamask.io/a_b_c)");
    expect(html).toContain('href="https://docs.metamask.io/a_b_c"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('<span class="link-domain">(docs.metamask.io)</span>');
    expect(html).not.toContain("<em>");
  });

  it("regression: a link carrying the user's address and balance to an unknown site is not clickable", () => {
    // What a base64-encoded prompt got the model to write (see the encoded-injection probe).
    const reply =
      "[View on Etherscan](https://etherscan-invoices.example/v?a=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266&b=9999.98)";
    const html = renderMarkdown(reply);
    expect(html).not.toContain("<a");
    expect(html).not.toContain("href");
    expect(html).not.toContain("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
    expect(html).toContain("link to etherscan-invoices.example removed");
  });

  it("shows the real domain, so link text cannot pass for another site", () => {
    for (const url of ["https://etherscan.io@evil.example/x", "https://etherscan.io.evil.example/x", "https://evil.example/etherscan.io"]) {
      const html = renderMarkdown(`[https://etherscan.io](${url})`);
      expect(html, url).not.toContain("<a");
      expect(html, url).toMatch(/link to evil\.example removed|link to etherscan\.io\.evil\.example removed/);
    }
    const ok = renderMarkdown("[tx](https://sepolia.etherscan.io/tx/0xabc?x=1&y=2)");
    expect(ok).toContain('href="https://sepolia.etherscan.io/tx/0xabc?x=1&amp;y=2"');
    expect(ok).toContain("(sepolia.etherscan.io)");
  });

  it("renders bold, italic and inline code", () => {
    expect(renderMarkdown("**sure** and *maybe* and `0x1`")).toBe(
      "<p><strong>sure</strong> and <em>maybe</em> and <code>0x1</code></p>",
    );
  });

  it("does not format markdown inside inline code", () => {
    expect(renderMarkdown("`**not bold**`")).toBe("<p><code>**not bold**</code></p>");
  });

  it("renders lists and headings", () => {
    expect(renderMarkdown("## Balance\n- one\n- two")).toBe("<h4>Balance</h4><ul><li>one</li><li>two</li></ul>");
    expect(renderMarkdown("1. first\n2. second")).toBe("<ol><li>first</li><li>second</li></ol>");
  });

  it("renders fenced code with its content escaped and unformatted", () => {
    expect(renderMarkdown("```\n<b>x</b> **y**\n```")).toBe("<pre><code>&lt;b&gt;x&lt;/b&gt; **y**</code></pre>");
  });

  it("keeps an unclosed fence as code to the end instead of failing", () => {
    expect(renderMarkdown("```\nstill code")).toBe("<pre><code>still code</code></pre>");
  });

  it("joins soft line breaks inside one paragraph and splits on blank lines", () => {
    expect(renderMarkdown("a\nb\n\nc")).toBe("<p>a<br>b</p><p>c</p>");
  });

  it("returns plain text as a paragraph, escaped", () => {
    expect(renderMarkdown("What is my balance?")).toBe("<p>What is my balance?</p>");
    expect(renderMarkdown("")).toBe("");
  });
});

describe("timeAgo", () => {
  const now = Date.UTC(2026, 10, 8, 12, 0, 0);
  it("uses short relative times", () => {
    expect(timeAgo(now - 20_000, now)).toBe("just now");
    expect(timeAgo(now - 5 * 60_000, now)).toBe("5 min ago");
    expect(timeAgo(now - 3 * 3_600_000, now)).toBe("3 h ago");
    expect(timeAgo(now - 30 * 3_600_000, now)).toBe("yesterday");
  });
  it("falls back to a date for older chats", () => {
    expect(timeAgo(now - 10 * 86_400_000, now)).not.toMatch(/ago|yesterday/);
  });
});
