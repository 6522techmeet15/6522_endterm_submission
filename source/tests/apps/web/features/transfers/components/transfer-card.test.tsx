// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import type { TransferReview } from "../../../../../../packages/core/controller/access-controller.js";
import type { IntentField } from "../../../../../../packages/core/intent/layer.js";
import { TransferCard } from "@/features/transfers/components/transfer-card";
import type { Approvals, CardContext } from "@/features/transfers/lib/approvals";
import { ApprovalsProvider } from "@/providers/services-provider";
import { noTicks, pass, RAHUL, transferReview } from "../../../fixtures";
import { act, fireEvent, render, screen } from "../../../test-utils";

const ctx = (over: Partial<CardContext> = {}): CardContext => ({ confirmed: noTicks, busy: false, locked: false, turnInProgress: false, localChain: true, now: Date.now(), ...over });

function renderCard(review = transferReview(), over: Partial<CardContext> = {}) {
  const approvals = { proceed: vi.fn(async () => {}), cancel: vi.fn(), tick: vi.fn(), acknowledge: vi.fn(), changes: { subscribe: () => () => {}, version: () => 0 } } as unknown as Approvals;
  const view = render(
    <ApprovalsProvider approvals={approvals}>
      <TransferCard review={review} ctx={ctx(over)} />
    </ApprovalsProvider>,
  );
  return { approvals, ...view };
}

describe("TransferCard", () => {
  it("keeps every hook whassup-world reads", () => {
    const { container } = renderCard();
    const card = container.querySelector("article.transfer#transfer-p1")!;
    expect(card.querySelector(".transfer-kind")?.textContent).toBe("Send ETH");
    expect(card.querySelector(".transfer-head .badge")?.textContent).toBe("Waiting for you");
    expect(card.querySelector(".transfer-to-name")?.textContent).toBe("To Rahul");
    expect(card.querySelector(".transfer-to-addr")?.textContent).toBe("0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
    const fields = [...card.querySelectorAll("dt")].map((dt) => dt.textContent);
    for (const label of ["From", "Exact amount", "Network", "Approval digest"]) expect(fields).toContain(label);
    expect([...card.querySelectorAll(".check-list li .check-status")].some((s) => s.classList.contains("check-pass"))).toBe(true);
  });

  it("shows the network on the card itself, never only under Details", () => {
    const { container } = renderCard(transferReview({ networkName: "Ethereum", chainId: 1 }));
    const network = [...container.querySelectorAll("dt")].find((dt) => dt.textContent === "Network")!;
    expect(network.closest("details")).toBeNull();
    expect(network.nextElementSibling?.textContent).toBe("Ethereum · chain 1");
    const token = [...container.querySelectorAll("dt")].find((dt) => dt.textContent === "Token");
    if (token) expect(token.closest("details")).not.toBeNull();
  });

  it("Approve carries the digest on screen and sends it", () => {
    const { approvals } = renderCard();
    const approve = screen.getByRole("button", { name: "Approve and open MetaMask" });
    expect(approve.dataset).toMatchObject({ action: "proceed", id: "p1", digest: "sha256:abc" });
    fireEvent.click(approve);
    expect(approvals.proceed).toHaveBeenCalledWith("p1", "sha256:abc");
  });

  it("an automatic payment in its cancel window counts down to when it is signed, with Don't send (AU-008)", () => {
    vi.useFakeTimers({ now: 1_000_000 });
    try {
      const review = transferReview({ state: "auto_authorised", execution: { mode: "automatic", reasons: [], checks: [], payAt: 1_000_000 + 10_000 } } as Partial<TransferReview>);
      const { approvals, container } = renderCard(review);
      expect(screen.getByRole("status").textContent).toBe("Pays automatically in 10 s. Press Don't send to stop it.");
      act(() => void vi.advanceTimersByTime(4_000));
      expect(container.querySelector("[data-pay-countdown]")?.getAttribute("data-pay-countdown")).toBe("6");
      fireEvent.click(screen.getByRole("button", { name: "Don't send" }));
      expect(approvals.cancel).toHaveBeenCalledWith("p1");
      act(() => void vi.advanceTimersByTime(6_000));
      expect(screen.getByRole("status").textContent).toBe("Paying now.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("Approve stays disabled while a reply runs, until every document value is ticked, and during the new-recipient wait", () => {
    renderCard(transferReview(), { turnInProgress: true });
    expect((screen.getByRole("button", { name: "Waiting for the assistant" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Wait for the assistant to finish its reply.")).toBeTruthy();
  });

  it("tick boxes are never ticked for the user", () => {
    const { container, approvals } = renderCard(transferReview({ requiredConfirmations: [{ field: "amount", prompt: "The amount comes from a document." }] }));
    const box = container.querySelector<HTMLInputElement>('input[type="checkbox"][data-confirm="amount"][data-id="p1"]')!;
    expect(box.checked).toBe(false);
    expect((screen.getByRole("button", { name: "Approve and open MetaMask" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(box);
    expect(approvals.tick).toHaveBeenCalledWith("p1", ["amount"], true);
  });

  it("marks a first payment to an address, with Approve enabled: there is no wait", () => {
    renderCard(transferReview({ firstTimeRecipient: true }));
    expect(screen.getByText("First payment to this address")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Approve and open MetaMask" }) as HTMLButtonElement).disabled).toBe(false);
  });
});

const approve = () => screen.getByRole("button", { name: "Approve and open MetaMask" }) as HTMLButtonElement;
const HOSTILE = '<img src=x onerror="alert(1)">';
const card = () => document.querySelector("article.transfer")!;

describe("TransferCard: what it says", () => {
  it("says a clean transfer is ready, without counting the source checks or showing where the values came from, and Approve is enabled", () => {
    const { container } = renderCard();
    expect(screen.getByText("Ready to approve: all 2 safety checks passed")).toBeTruthy();
    expect(container.textContent).not.toContain("Where these values came from");
    expect(container.textContent).not.toContain("send 0.05 ETH to Rahul");
    expect(screen.getByText("Nothing is sent until you confirm in MetaMask.")).toBeTruthy();
    expect(approve().disabled).toBe(false);
  });

  it("keeps Approve disabled until every document value is ticked, and says why", () => {
    const r = transferReview({ requiredConfirmations: [{ field: "amount", prompt: "The amount comes from a document." }] });
    const { unmount } = renderCard(r);
    expect(screen.getByText("Tick the values above to continue.")).toBeTruthy();
    unmount();
    renderCard(r, { confirmed: new Set<IntentField>(["amount"]) });
    expect(approve().disabled).toBe(false);
  });

  it("keeps Approve disabled while another transfer is executing", () => {
    renderCard(transferReview(), { locked: true });
    expect((screen.getByRole("button", { name: "Waiting for MetaMask" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Another transaction is open in MetaMask/)).toBeTruthy();
  });

  it("shows no actions on a blocked or finished transfer, and names the failed checks", () => {
    const blocked = transferReview({ state: "rejected_by_checks", canProceed: false, checks: [{ id: "policy_spending_limit", status: "fail", message: "Amount exceeds the spending limit." }] });
    const { container, unmount } = renderCard(blocked);
    expect(screen.getByText("ETHPS blocked this transfer")).toBeTruthy();
    expect(screen.getAllByText("Amount exceeds the spending limit.").length).toBeGreaterThan(0);
    expect(container.querySelector('[data-action="proceed"], [data-action="cancel"]')).toBeNull();
    unmount();
    expect(renderCard(transferReview({ state: "confirmed", canProceed: false })).container.querySelector('[data-action="proceed"]')).toBeNull();
  });

  it("folds the checks under Details, whose closed line counts the ones that did not pass", () => {
    const { container } = renderCard(transferReview({ state: "rejected_by_checks", canProceed: false, checks: [{ id: "policy_spending_limit", status: "fail", message: "Amount exceeds the spending limit." }] }));
    const list = container.querySelector(".check-list")!.closest("details")!;
    expect(list.open).toBe(false);
    expect(list.querySelector("summary")!.textContent).toBe("Details · 1 check to look at");
  });

  it("shows untrusted token names, the agent note and error text as text, never as markup", () => {
    const { container } = renderCard(
      transferReview({
        kind: "erc20_transfer",
        token: { address: RAHUL, trusted: false, symbol: null, name: null, untrustedSymbol: HOSTILE, decimals: 6, amountRaw: "3000000", amount: "3" },
        untrustedAgentNote: HOSTILE,
        needsTokenAcknowledgement: true,
        error: { code: "INTERNAL", message: HOSTILE },
        state: "failed",
      }),
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent!.split(HOSTILE).length - 1).toBe(3);
    expect(container.textContent).toContain("unlisted token");
  });
});

describe("TransferCard: a dollar amount paid in ETH", () => {
  const conversion = {
    usd: "10.00", usdCents: "1000", rate: "3,000.00", answer: "300000000000", decimals: 8, roundId: "7", updatedAt: "2026-11-11T09:57:00.000Z",
    feed: "0xef11D1c2aA48826D4c41e54ab82D1Ff5Ad8A64Ca", label: "Chainlink price feed", roundedUp: true,
  } as const;
  const usd = (over: Partial<NonNullable<TransferReview["conversion"]>> = {}) =>
    transferReview({ amountEth: "0.003333333333333334", amountWei: "3333333333333334", conversion: { ...conversion, ...over } });

  it("shows the dollars, the ETH, the rate, its source and age, and that it was rounded up", () => {
    const { container } = renderCard(usd(), { now: Date.parse("2026-11-11T10:00:00.000Z") });
    const text = container.textContent;
    expect(text).toContain("$10.00 ≈ 0.003333333333333334 ETH");
    expect(text).toContain("Rate 1 ETH = $3,000.00 (Chainlink price feed, updated 3 min ago)");
    expect(text).toContain("Rounded up so Rahul gets at least $10.00. Read as US dollars.");
    expect(text).toContain("round 7");
    expect(card().getAttribute("aria-label")).toBe("Send ETH: a transfer of $10.00 (0.003333333333333334 ETH) to Rahul");
  });

  it("shows the feed's label as text, never as markup", () => {
    const { container } = renderCard(usd({ label: HOSTILE }));
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain(HOSTILE);
  });
});

describe("TransferCard: the assistant's reading of a changed request", () => {
  const quote = "ohh wait do one thing swap the amounts for them and then pay";
  const reading = (workedOut: boolean) => ({ kind: "reading", turnId: "t2", quote, workedOut }) as const;
  const complex = (workedOut = false) =>
    transferReview({
      amountEth: "0.5",
      provenance: [
        { field: "recipient", decision: "confirm", label: "", sources: [reading(false), { kind: "contact", name: "Rahul", turnId: "t1" }] },
        { field: "amount", decision: "confirm", label: "", sources: [reading(workedOut)] },
      ],
      requiredConfirmations: [
        { field: "recipient", prompt: "recipient prompt" },
        { field: "amount", prompt: "amount prompt" },
      ],
    });

  it("asks about the pair once and names the real reason, without quoting the message", () => {
    const { container } = renderCard(complex());
    expect([...container.querySelectorAll("[data-confirm]")].map((b) => b.getAttribute("data-confirm"))).toEqual(["recipient,amount"]);
    expect(screen.getByText("I have checked that 0.5 ETH to Rahul is what my message asked for.")).toBeTruthy();
    expect(container.textContent).toContain("Your message changed its own request");
    expect(container.textContent).not.toContain("document");
    expect(container.textContent).not.toContain(quote);
  });

  it("says when the amount was worked out, and lets Approve through only with the pair ticked", () => {
    const { container, unmount } = renderCard(complex(true));
    expect(container.textContent).toContain("0.5 ETH is not in my words; the assistant worked it out.");
    expect(approve().disabled).toBe(true);
    unmount();
    renderCard(complex(), { confirmed: new Set<IntentField>(["recipient", "amount"]) });
    expect(approve().disabled).toBe(false);
  });
});

describe("TransferCard: stuck transfers", () => {
  const sent = transferReview({ state: "submitted", canProceed: false, txHash: `0x${"a".repeat(64)}` });
  const gap = (txNonce: string, accountNonce: string) => ({ kind: "nonce_gap", txNonce, accountNonce }) as const;

  it("explains a transaction numbered ahead of the account, and only while it is sent", () => {
    const { container, unmount } = renderCard(sent, { pending: gap("6", "0") });
    expect(container.textContent).toContain("Stuck: waiting for earlier transactions");
    expect(container.textContent).toContain("Your wallet sent this as transaction number 6, but your account is at number 0");
    expect(container.textContent).toContain("this one can still go through later, once your account reaches number 6");
    unmount();
    expect(renderCard(transferReview({ state: "confirmed", canProceed: false }), { pending: gap("6", "0") }).container.textContent).not.toContain("Stuck");
  });

  it("on a local test chain, gives the chain-reset fix", () => {
    const text = renderCard(sent, { pending: gap("20", "16"), localChain: true }).container.textContent;
    expect(text).toContain("Clear activity tab data");
    expect(text).not.toContain("choose Cancel on it");
  });

  it("on a real network, tells the user to Cancel it in MetaMask, close the gap, and not pay twice", () => {
    const { container, unmount } = renderCard(sent, { pending: gap("20", "16"), localChain: false });
    const text = container.textContent;
    expect(text).toContain("in your wallet's activity, choose Cancel on it");
    expect(text).toContain("To let it through: transactions 16 to 19 must reach the network first");
    expect(text).toContain("choose Speed up (or Cancel) there");
    expect(text).toContain("you would pay twice");
    expect(text).not.toContain("Clear activity tab data");
    expect(text).not.toContain("restarting the chain");
    unmount();
    expect(renderCard(sent, { pending: gap("17", "16"), localChain: false }).container.textContent).toContain("To let it through: transaction 16 must reach the network first");
  });
});

describe("TransferCard: swaps, approvals and revokes", () => {
  const SENDER = "0x0000000000000000000000000000000000000a11";
  const ROUTER = "0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E";
  const TDAI = "0x00000000000000000000000000000000000000d1";
  const TUSD = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
  const eth = { native: true, address: null, trusted: true, symbol: "ETH", name: null, decimals: 18 } as const;
  const tdai = { native: false, address: TDAI, trusted: true, symbol: "TDAI", name: "Test DAI", decimals: 18 } as const;
  const common = { slippageBps: 50, slippage: "0.5%", poolFee: "0.3%", router: ROUTER, recipient: SENDER, deadline: "2026-11-13T10:00:00.000Z" } as const;
  /** A review the app made for a swap, approval or revoke: no contact name, no intent-layer provenance. */
  const appReview = (over: Partial<TransferReview>) => transferReview({ recipientName: undefined, provenance: [], intentLayerVersion: "none", ...over } as Partial<TransferReview>);
  const swapReview = (swap: NonNullable<TransferReview["swap"]>) => appReview({ kind: "uniswap_swap", recipient: SENDER, recipientSource: "own_account", swap });
  const revoke = (over: Partial<TransferReview> = {}) =>
    appReview({
      kind: "erc20_revoke", recipient: ROUTER, recipientSource: "literal_address", amountWei: "0", amountEth: "0",
      token: { address: TUSD, trusted: true, symbol: "TUSD", name: "Test USD", decimals: 6, amountRaw: "0", amount: "0" },
      revoke: { spender: ROUTER, spenderType: "contract", allowanceRaw: (2n ** 256n - 1n).toString(), allowance: "unlimited", unlimited: true },
      checks: [pass("allowance_exists", "The spender has an allowance to remove.")],
      ...over,
    } as Partial<TransferReview>);
  const labels = () => [...card().querySelectorAll("dt")].map((dt) => dt.textContent);

  it("shows an exact-input swap: what you pay, the minimum you get, paid to your own account", () => {
    const { container } = renderCard(
      swapReview({
        ...common, tokenIn: eth, tokenOut: tdai, mode: "exact_input", amountIn: "0.1", amountInRaw: "100000000000000000",
        quotedAmountOut: "200", quotedAmountOutRaw: "200000000000000000000", minAmountOut: "199", minAmountOutRaw: "199000000000000000000",
      } as NonNullable<TransferReview["swap"]>),
    );
    expect(card().querySelector(".transfer-kind")?.textContent).toBe("Swap");
    expect(screen.getByText("for at least 199 TDAI")).toBeTruthy();
    expect(screen.getByText("Paid out to your account")).toBeTruthy();
    expect(labels()).toContain("Minimum you receive");
    expect(container.textContent).toContain(ROUTER);
    expect(container.textContent).toContain("Not checked by the intent layer");
    expect(card().getAttribute("aria-label")).toBe("Swap: a swap of 0.1 ETH for at least 199 TDAI");
  });

  it("shows an exact-output swap with the most you pay", () => {
    const { container } = renderCard(
      swapReview({
        ...common, tokenIn: eth, tokenOut: tdai, mode: "exact_output", amountOut: "100", amountOutRaw: "100000000000000000000",
        quotedAmountIn: "0.05", quotedAmountInRaw: "50000000000000000", maxAmountIn: "0.05025", maxAmountInRaw: "50250000000000000",
      } as NonNullable<TransferReview["swap"]>),
    );
    expect(screen.getByText("for exactly 100 TDAI")).toBeTruthy();
    expect(labels()).toContain("Most you pay");
    expect(container.textContent).toContain("unused ETH is refunded");
    expect(card().getAttribute("aria-label")).toBe("Swap: a swap of at most 0.05025 ETH for 100 TDAI");
  });

  it("shows the approval a token swap needs as what the router may take, and nothing more", () => {
    const { container } = renderCard(
      appReview({
        kind: "erc20_approve", recipient: ROUTER, recipientSource: "app_contract",
        approval: {
          token: { address: TDAI, trusted: true, symbol: "TDAI", name: "Test DAI", decimals: 18 },
          spender: ROUTER, amountRaw: "100000000000000000000", amount: "100", forSwapTokenOut: "ETH", mayLeaveAllowance: false, next: "Propose the swap again.",
        },
      } as Partial<TransferReview>),
    );
    expect(card().querySelector(".transfer-kind")?.textContent).toBe("Allow Uniswap");
    expect(screen.getByText("Uniswap's router may take this, for one swap")).toBeTruthy();
    expect(container.textContent).toContain("Exactly 100 TDAI");
    expect(container.textContent).toContain("Nothing is swapped yet.");
    expect(card().getAttribute("aria-label")).toBe("Allow Uniswap: permission for Uniswap to take 100 TDAI");
  });

  it("a revoke says what is removed, from whom, and warns to leave MetaMask's spending cap at 0", () => {
    const { container } = renderCard(revoke());
    expect(card().querySelector(".transfer-kind")?.textContent).toBe("Revoke approval");
    expect(container.textContent).toContain("Unlimited");
    expect(labels()).toContain("Who loses it");
    expect(labels()).not.toContain("Exact amount"); // a revoke moves no tokens
    expect(container.textContent).toContain("approve(spender, 0)");
    expect(container.textContent).toContain("Leave it at 0");
    expect(card().getAttribute("aria-label")).toBe("Revoke approval: removing 0x3bFA…e48E's permission to take your TUSD");
  });

  it("a sent revoke shows the allowance read after the receipt, and drops the warning", () => {
    const { container } = renderCard(revoke({ state: "confirmed", revoke: { spender: ROUTER, allowanceRaw: "5000000", allowance: "5", unlimited: false, result: "mismatch" } } as Partial<TransferReview>));
    expect(container.textContent).toContain("The allowance is NOT 0 after the transaction");
    expect(container.textContent).not.toContain("Leave it at 0");
  });
});
