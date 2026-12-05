// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import type { LimitOrderRecord } from "../../../../../../packages/core/limit/index.js";
import type { LimitOrders } from "@/features/limit-orders/lib/limit-orders";
import { ApprovalDeck } from "@/features/transfers/components/approvals";
import type { Approvals } from "@/features/transfers/lib/approvals";
import type { Services } from "@/providers/services";
import { ApprovalsProvider, LimitOrdersProvider, ServicesProvider } from "@/providers/services-provider";
import { fireEvent, render, screen } from "../../../test-utils";

const FROM = "0x0000000000000000000000000000000000000a11";
const record = (over: Partial<LimitOrderRecord> = {}) =>
  ({
    id: "lo_1", kind: "limit_order", state: "awaiting_user_approval", createdAt: 0, expiresAt: 0, chainId: 11155111, from: FROM, digest: "0xd1",
    steps: [{ kind: "wrap", label: "Wrap ETH", status: "todo" }, { kind: "approve", label: "Approve CoW", status: "todo" }, { kind: "sign", label: "Sign order", status: "todo" }, { kind: "submit", label: "Send to CoW", status: "todo" }],
    checks: [{ id: "limit_price", status: "pass", message: "Your limit is 0.3% above the market now." }], warnings: [],
    sell: { address: "0x1", symbol: "WETH", decimals: 18, fromEth: true }, buy: { address: "0x2", symbol: "USDC", decimals: 6, fromEth: false },
    sellAmountRaw: "10000000000000000", buyAmountRaw: "30000000", limitPrice: "3000", priceUnit: "buy_per_sell", expiry: "week", validTo: 1_900_000_000,
    wrapRaw: "0", approveRaw: "0", marketBuyRaw: "29900000", belowMarketBps: -30, needsBelowMarketTick: false, pastedValues: [],
    typedData: { domain: { verifyingContract: "0x9008D19f58AAbD9eD0D60971565AA8510560ab41" }, message: { sellToken: "0x1", buyToken: "0x2" } },
    uid: "0xab", calls: [], gasEstimates: [], feeEstimateWei: null,
    ...over,
  }) as unknown as LimitOrderRecord;

function showLimit(r: LimitOrderRecord, locked = false) {
  const approvals = {
    current: () => ({ item: { kind: "limit", key: r.id, record: r }, position: 1, total: 1 }),
    items: () => [],
    deck: () => [{ kind: "limit", key: r.id, record: r }],
    later: vi.fn(),
    changes: { subscribe: () => () => {}, version: () => 0 },
  } as unknown as Approvals;
  const limits = {
    get: () => r,
    ticked: () => new Set(),
    tick: vi.fn(),
    approve: vi.fn(async () => {}),
    dismiss: vi.fn(),
    checking: new Set(),
    locked,
    outsideWords: false,
    changes: { subscribe: () => () => {}, version: () => 0 },
  } as unknown as LimitOrders;
  render(
    <ServicesProvider services={{} as Services}>
      <ApprovalsProvider approvals={approvals}>
        <LimitOrdersProvider limits={limits}>
          <ApprovalDeck />
        </LimitOrdersProvider>
      </ApprovalsProvider>
    </ServicesProvider>,
  );
  return { approvals, limits };
}

describe("a limit order in the approval window", () => {
  it("has its own title and card, and Approve is bound to the digest shown", () => {
    const { limits } = showLimit(record());
    expect(screen.getByText("Place this limit order?")).toBeTruthy();
    expect(screen.getByText("Public")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Approve and open MetaMask" }));
    expect(limits.approve).toHaveBeenCalledWith("lo_1", "0xd1");
  });

  it("folds its checks until the user opens them, counting any that did not pass on the closed line", () => {
    showLimit(record({ checks: [{ id: "limit_price", status: "warn", message: "Your limit is 5% below the market now." }] } as unknown as Partial<LimitOrderRecord>));
    const checks = screen.getByText("Your limit is 5% below the market now.").closest("details")!;
    expect(checks.open).toBe(false);
    expect(checks.querySelector("summary")!.textContent).toBe("Safety checks · 1 check to look at");
  });

  it("a cancellation gets its own title; Approve waits while something else runs", () => {
    showLimit(record({ kind: "cancel_order", mode: "free", orderSummary: "Sell 0.01 ETH for at least 30 USDC", steps: [] } as unknown as Partial<LimitOrderRecord>), true);
    expect(screen.getByText("Cancel this limit order?")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Approve and open MetaMask" }) as HTMLButtonElement).disabled).toBe(true);
  });
});
