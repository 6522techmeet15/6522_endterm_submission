// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { ANY_DELEGATE, type ClaimTicket } from "#packages/core/automations/index.js";
import { DELEGATION_FRAMEWORK } from "../../../../../../packages/shared/config/delegation.js";
import { ReceivePayment } from "@/features/automations/components/receive-payment";
import { NOT_A_CLAIM_LINK_MESSAGE, type ClaimDeps } from "@/features/automations/lib/claim";
import { fireEvent, render, screen } from "../../../test-utils";

// The dry run asks the network; here it answers what a test sets.
const dryRun = vi.hoisted(() => ({ reason: null as string | null }));
vi.mock("@/features/automations/lib/permission-pay", async (load) => ({
  ...(await load<typeof import("@/features/automations/lib/permission-pay")>()),
  simulateRedeem: async () => dryRun.reason,
}));

const MANAGER = DELEGATION_FRAMEWORK.sepolia.delegationManager;
const PAYEE = "0x4444444444444444444444444444444444444444";
const START = 1_800_000_000;

// No network: the wallet is fake, and the tickets are periodic, so no stream is read.
function fakeDeps(over: Partial<ClaimDeps> = {}): ClaimDeps {
  return {
    setup: { chainId: 11155111, networkName: "Sepolia", delegationManager: MANAGER, tokens: [], nativeSymbol: "ETH" },
    rpcUrl: "http://127.0.0.1:1",
    explorerUrl: "https://sepolia.etherscan.io",
    wallet: { getAccount: async () => null, getChainId: async () => 11155111, sendTransaction: async () => `0x${"00".repeat(32)}` },
    now: () => (START + 60) * 1000,
    ...over,
  };
}

const ticket: ClaimTicket = {
  v: 1,
  chainId: 11155111,
  delegationManager: MANAGER as `0x${string}`,
  context: "0x00112233",
  permissionId: `0x${"ab".repeat(32)}`,
  delegate: ANY_DELEGATE,
  payee: PAYEE,
  asset: { kind: "native", symbol: "ETH", decimals: 18 },
  kind: "periodic",
  amount: "50000000000000000",
  startTime: START,
  expiry: START + 86_400,
  title: `<img src=x onerror="alert(1)">`,
};

describe("Receive a payment", () => {
  it("asks only for the claim link", () => {
    render(<ReceivePayment deps={fakeDeps()} />);
    expect(screen.getByLabelText("Claim link")).toBeTruthy();
    expect(screen.queryByText(/claim key/i)).toBeNull();
  });

  it("says a malformed link is not a claim link", async () => {
    render(<ReceivePayment deps={fakeDeps()} />);
    fireEvent.change(screen.getByLabelText("Claim link"), { target: { value: "https://app.example/" } });
    fireEvent.click(screen.getByRole("button", { name: "Open link" }));
    expect((await screen.findByRole("alert")).textContent).toBe(NOT_A_CLAIM_LINK_MESSAGE);
  });

  it("shows a valid ticket's rows as text, and Claim is on while it can be claimed", async () => {
    const { container } = render(<ReceivePayment deps={fakeDeps()} initialTicket={{ ticket }} />);
    expect(await screen.findByText("Can be claimed")).toBeTruthy();
    expect(screen.getByText(ticket.title!)).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText("0.05 ETH per claim")).toBeTruthy();
    expect(screen.getByRole("link", { name: "View on explorer" }).getAttribute("href")).toBe(`https://sepolia.etherscan.io/address/${PAYEE}`);
    expect((screen.getByRole("button", { name: "Claim" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("turns Claim off when the payment was already claimed, and says so", async () => {
    dryRun.reason = "NativeTokenPeriodTransferEnforcer:transfer-amount-exceeded";
    render(<ReceivePayment deps={fakeDeps()} initialTicket={{ ticket }} />);
    expect(await screen.findByText(/already claimed/)).toBeTruthy();
    expect(screen.getByText("Nothing to claim now")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Claim" }) as HTMLButtonElement).disabled).toBe(true);
    dryRun.reason = null;
  });

  it("turns Claim off after a revoke", async () => {
    dryRun.reason = "CannotUseADisabledDelegation";
    render(<ReceivePayment deps={fakeDeps()} initialTicket={{ ticket }} />);
    expect(await screen.findByText(/This permission was revoked/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Claim" }) as HTMLButtonElement).disabled).toBe(true);
    dryRun.reason = null;
  });

  it("keeps Claim off before the page's wallet is ready", async () => {
    render(<ReceivePayment deps={fakeDeps({ wallet: null })} initialTicket={{ ticket }} />);
    expect(await screen.findByText("Can be claimed")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Claim" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("refuses a link for another network, and says when the app has no network connection", async () => {
    const { unmount } = render(<ReceivePayment deps={fakeDeps()} initialTicket={{ ticket: { ...ticket, chainId: 1 } }} />);
    expect(await screen.findByText("This link cannot be claimed here")).toBeTruthy();
    unmount();
    render(<ReceivePayment deps={fakeDeps({ rpcUrl: "" })} initialTicket={{ ticket }} />);
    expect(await screen.findByText(/no network connection set up for claims/)).toBeTruthy();
  });
});
