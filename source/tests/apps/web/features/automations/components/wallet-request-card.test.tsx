// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import type { WalletRequestView } from "#packages/core/automations/index.js";
import type { CheckResult } from "#packages/core/validation/index.js";
import { WalletRequestCard } from "@/features/automations/components/wallet-request-card";
import { UPGRADE, type Automations } from "@/features/automations/lib/automations";
import type { WalletInfo } from "@/features/wallet/hooks/use-wallet-info";
import { createChanges } from "@/lib/utils";
import type { Services } from "@/providers/services";
import { AutomationsProvider, ServicesProvider } from "@/providers/services-provider";
import { act, fireEvent, render, screen } from "../../../test-utils";

const VIEW = {
  requestId: "wr_0123456789abcdef",
  feature: "scheduled_payment",
  state: "waiting_for_user",
  title: "Pay Rahul 0.05 ETH on Tue 1 Dec 2026",
  summary: "MetaMask is asked for a permission.",
  worstCase: "At most 0.05 ETH can leave your wallet.",
  details: [],
  request: {
    method: "wallet_watchAsset",
    token: { address: "0x0000000000000000000000000000000000000001", symbol: "USDC", decimals: 6 },
  },
  createdAt: 0,
  updatedAt: 0,
} as unknown as WalletRequestView;

/** Only what the card reads; no wallet or network. */
function renderCard(view: WalletRequestView, chainId = 11155111) {
  const automations = {
    service: { get: () => view, chainIdOf: () => chainId },
    errors: new Map(),
    ticked: () => new Set(),
    busy: null,
    locked: false,
    changes: { subscribe: () => () => {}, version: () => 0 },
    open: () => {},
    dismiss: () => {},
    shared: () => {},
  } as unknown as Automations;
  return render(
    <AutomationsProvider automations={automations}>
      <WalletRequestCard requestId={view.requestId} />
    </AutomationsProvider>,
  );
}

describe("WalletRequestCard", () => {
  it("names the network the request was made for", () => {
    for (const [chainId, name] of [
      [11155111, "Sepolia"],
      [1, "Ethereum"],
    ] as const) {
      const { container, unmount } = renderCard(VIEW, chainId);
      const network = [...container.querySelectorAll("dt")].find((dt) => dt.textContent === "Network");
      expect(network?.nextElementSibling?.textContent).toBe(name);
      unmount();
    }
  });
});

const TANMAY = "0xb3BB000000000000000000000000000000008194";
const check = (id: string, message: string, status: CheckResult["status"] = "pass"): CheckResult => ({ id, status, message }) as CheckResult;
const pass = (id: string, message: string) => check(id, message);

function ticketView(over: Partial<WalletRequestView> = {}): WalletRequestView {
  return {
    requestId: "wr_00000000000000a1",
    feature: "scheduled_payment",
    state: "waiting_for_user",
    title: "Pay Tanmay 0.001 ETH on Tue 1 Dec 2026, 20:00",
    summary: "This app's own key will sign this payment inside your spend limit, so MetaMask does not open.",
    worstCase: "At most 0.001 ETH can leave your wallet, only to Tanmay, once.",
    details: [
      { label: "To", value: `Tanmay (${TANMAY})` },
      { label: "Amount", value: "0.001 ETH, once" },
      { label: "Can be paid from", value: "Tue 1 Dec 2026, 20:00" },
      { label: "Ends", value: "Tue 8 Dec 2026, 20:00 (1 week to pay it)" },
      { label: "Inside your spend limit", value: "Up to 0.003 ETH every week. Scheduled and automatic payments share it." },
      { label: "Who pays it", value: "Once you approve, send the claim link from this card." },
      { label: "Cancel", value: "Cancel it in Activity, with no MetaMask screen." },
    ],
    request: { method: "app_key_ticket", ticket: { budgetId: `0x${"11".repeat(32)}`, payee: TANMAY, asset: { kind: "native", symbol: "ETH", decimals: 18 }, amount: 10n ** 15n, startTime: 1, expiry: 2 } },
    checks: [pass("recipient", "Tanmay is one of your contacts."), pass("amount", "Inside your limit.")],
    createdAt: 0,
    updatedAt: 0,
    ...over,
  } as WalletRequestView;
}

/** The text a user sees without opening anything: everything outside a closed <details>. */
function shown(): string {
  const clone = document.body.cloneNode(true) as HTMLElement;
  for (const d of clone.querySelectorAll("details:not([open])")) for (const c of [...d.children]) if (c.tagName !== "SUMMARY") c.remove();
  return clone.textContent ?? "";
}

describe("Schedule card: short, like the transfer card", () => {
  it("shows who, how much, when and the network up front; the summary, worst case, other rows and passed checks are one click away", () => {
    renderCard(ticketView());
    const visible = shown();
    for (const text of ["Pay Tanmay 0.001 ETH", "Sepolia", "Tanmay (", "0.001 ETH, once", "Tue 1 Dec 2026, 20:00", "1 week to pay it", "Checks passed", "Approve"]) expect(visible).toContain(text);
    for (const text of ["Worst case", "MetaMask does not open, so", "Up to 0.003 ETH every week", "Who pays it", "Tanmay is one of your contacts"]) expect(visible).not.toContain(text);
    // Folded, not gone.
    expect(screen.getByText("Worst case")).toBeTruthy();
    expect(screen.getByText("Tanmay is one of your contacts.")).toBeTruthy();
  });

  it("folds a check that did not pass too, counting it on the closed line; a row saying the spend limit was not used stays in view", () => {
    renderCard(
      ticketView({
        details: [...ticketView().details, { label: "Spend limit not used", value: "Your spend limit ends before this payment ends. So MetaMask is asked for this payment on its own." }],
        checks: [pass("recipient", "Tanmay is one of your contacts."), check("amount", "More than you usually send.", "warn")],
      }),
    );
    const visible = shown();
    expect(visible).not.toContain("More than you usually send.");
    expect(visible).toContain("Details · 1 check to look at");
    expect(visible).toContain("Your spend limit ends before this payment ends.");
    expect(visible).not.toContain("Checks passed");
    // Folded, not gone.
    expect(screen.getByText("More than you usually send.")).toBeTruthy();
  });

  it("a card with no who/how-much rows keeps its summary up front, next to the network", () => {
    renderCard(ticketView({ feature: "smart_account_upgrade", details: [{ label: "Why", value: "Scheduled payments need MetaMask's smart account." }], summary: "MetaMask will be asked to upgrade your account.", checks: [] } as Partial<WalletRequestView>));
    expect(shown()).toContain("MetaMask will be asked to upgrade your account.");
    expect(shown()).toContain("Sepolia");
    expect(shown()).not.toContain("Scheduled payments need MetaMask's smart account.");
  });
});

describe("Permission card on a plain account: the card offers the upgrade (#366)", () => {
  const PLAIN = { accountType: "eoa" } as const;
  const SMART = { accountType: "eip7702_delegated", metamaskSmartAccount: true } as const;
  const permission = {
    ...VIEW,
    request: { method: "wallet_requestExecutionPermissions", permission: {} },
  } as unknown as WalletRequestView;

  /**
   * The card with the wallet's account as the page reads it (useWalletInfo); `account` can change later. `upgrading`
   * and `error` are the upgrade's state as Automations has it (tests/apps/web/features/automations/lib/automations.test.ts).
   */
  function renderPermission(
    account: Partial<WalletInfo>,
    { locked = false, upgrading = null, error, unreadable = false }: { locked?: boolean; upgrading?: Automations["upgrading"]; error?: string; unreadable?: boolean } = {},
  ) {
    const changes = createChanges();
    const wallet = { changes, metaMask: true };
    let info = account;
    const core = {
      changes: createChanges(),
      error: unreadable ? "The wallet could not be read." : null,
      controller: { getWalletInfo: async () => ({ connected: true, address: TANMAY, chainId: 11155111, onExpectedNetwork: true, warnings: [], ...info }) },
      walletAdapter: { getBalance: async () => 0n },
    };
    const automations = {
      service: { get: () => permission, chainIdOf: () => 11155111 },
      errors: new Map(error ? [[UPGRADE, error]] : []),
      ticked: () => new Set(),
      busy: null,
      locked,
      upgrading,
      upgrades: 0,
      upgrade() {
        this.upgrades++;
      },
      changes: { subscribe: () => () => {}, version: () => 0 },
      open: () => {},
      dismiss: () => {},
    };
    render(
      <ServicesProvider services={{ core, wallet } as unknown as Services}>
        <AutomationsProvider automations={automations as unknown as Automations}>
          <WalletRequestCard requestId={permission.requestId} />
        </AutomationsProvider>
      </ServicesProvider>,
    );
    // The upgrade went through: Automations tells the wallet, and every screen reads the account again.
    const upgraded = (next: Partial<WalletInfo>) => {
      info = next;
      changes.notify();
    };
    return { upgraded, automations };
  }

  const open = () => screen.getByRole<HTMLButtonElement>("button", { name: "Open MetaMask" });

  it("says to upgrade first, upgrades in one click, and turns Open MetaMask on once the upgrade went through", async () => {
    const { upgraded, automations } = renderPermission(PLAIN);
    const upgrade = await screen.findByRole<HTMLButtonElement>("button", { name: "Upgrade to smart account" });
    expect(screen.getByText("Upgrade to a smart account first")).toBeTruthy();
    expect(screen.getByText(/This needs MetaMask's smart account/)).toBeTruthy();
    expect(open().disabled).toBe(true);
    // Straight to MetaMask: no dialog of the app's own in between.
    fireEvent.click(upgrade);
    expect(automations.upgrades).toBe(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => upgraded(SMART));
    expect(screen.queryByRole("button", { name: "Upgrade to smart account" })).toBeNull();
    expect(open().disabled).toBe(false);
  });

  it("turns Open MetaMask on only for an account that reads as MetaMask's smart account", async () => {
    renderPermission(SMART);
    await act(async () => {}); // the account read
    expect(screen.queryByRole("button", { name: "Upgrade to smart account" })).toBeNull();
    expect(open().disabled).toBe(false);
  });

  it("keeps Open MetaMask off, with no upgrade offered, for an account delegated to another contract", async () => {
    renderPermission({ accountType: "eip7702_delegated" });
    expect(await screen.findByText(/the connected account is not one on this network/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Upgrade to smart account" })).toBeNull();
    expect(open().disabled).toBe(true);
  });

  it("keeps Open MetaMask off while the account cannot be read", () => {
    renderPermission(SMART, { unreadable: true });
    expect(screen.getByText(/Checking whether your account is MetaMask's smart account/)).toBeTruthy();
    expect(open().disabled).toBe(true);
  });

  it("keeps the upgrade off while MetaMask has it or the network confirms it, and says which", async () => {
    for (const [upgrading, says] of [["in_wallet", /Approve the upgrade on MetaMask's own screen/], ["confirming", /your account reads as a smart account/]] as const) {
      renderPermission(PLAIN, { upgrading });
      expect((await screen.findByRole<HTMLButtonElement>("button", { name: "Upgrading…" })).disabled).toBe(true);
      expect(screen.getByText(says)).toBeTruthy();
      expect(open().disabled).toBe(true);
      document.body.innerHTML = "";
    }
  });

  it("after a rejected upgrade, says why and lets the user try again", async () => {
    renderPermission(PLAIN, { error: "You rejected the upgrade in MetaMask." });
    expect((await screen.findByRole<HTMLButtonElement>("button", { name: "Upgrade to smart account" })).disabled).toBe(false);
    expect(screen.getByRole("alert").textContent).toBe("You rejected the upgrade in MetaMask.");
  });

  it("keeps the upgrade off while the assistant still replies, like Open MetaMask", async () => {
    renderPermission(PLAIN, { locked: true });
    expect((await screen.findByRole<HTMLButtonElement>("button", { name: "Upgrade to smart account" })).disabled).toBe(true);
    expect(open().disabled).toBe(true);
  });
});
