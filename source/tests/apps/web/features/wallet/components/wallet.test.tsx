// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { ConnectDialog, NetworkAlert, WalletMenu } from "@/features/wallet/components/wallet";
import { NETWORK_KEY } from "@/lib/config";
import { ServicesProvider } from "@/providers/services-provider";
import { MockEip1193Provider } from "../../../../../helpers/mock-eip1193.js";
import { act, fireEvent, render, screen, testServices, waitFor } from "../../../test-utils";

function Menu() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <WalletMenu onConnect={() => setOpen(true)} />
      <ConnectDialog open={open} onClose={() => setOpen(false)} />
    </>
  );
}

async function renderWallet(account: string | null, chainId?: number) {
  const { services, metamask } = await testServices(account);
  if (chainId) metamask.chainId = chainId;
  render(
    <ServicesProvider services={services}>
      <NetworkAlert />
      <Menu />
    </ServicesProvider>,
  );
  await act(() => services.start());
  return { services, metamask };
}

describe("wallet menu", () => {
  it("not connected: Connect wallet opens the choice of MetaMask or a phone, and MetaMask connects", async () => {
    const { metamask, services } = await renderWallet(null);
    fireEvent.click(await screen.findByRole("button", { name: "Connect wallet" }));
    expect(screen.getByRole("dialog", { name: "Connect a wallet" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "Show QR code" }) as HTMLButtonElement).disabled).toBe(!services.wallet.phoneConfigured);
    metamask.account = "0x0000000000000000000000000000000000000a11";
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Use MetaMask" })));
    expect(await screen.findByText("0x0000…0a11")).toBeTruthy();
    expect(services.wallet.source).toBe("browser");
  });

  it("lists every wallet extension that announces itself, and connects the one picked", async () => {
    const rabby = new MockEip1193Provider({ account: null, chainId: 1 });
    const answer = () =>
      window.dispatchEvent(
        new CustomEvent("eip6963:announceProvider", { detail: { info: { uuid: "u1", rdns: "io.rabby", name: "Rabby <b>Wallet</b>", icon: "data:image/svg+xml;base64,PHN2Zy8+" }, provider: rabby } }),
      );
    window.addEventListener("eip6963:requestProvider", answer);
    try {
      const { services } = await renderWallet(null);
      fireEvent.click(await screen.findByRole("button", { name: "Connect wallet" }));
      expect(screen.queryByText("io.rabby")).toBeNull(); // the id an extension announces is not shown
      expect(screen.getByText("Rabby <b>Wallet</b>")).toBeTruthy(); // text, never markup
      rabby.account = "0x0000000000000000000000000000000000000b22";
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Use Rabby <b>Wallet</b>" })));
      expect(await screen.findByText("0x0000…0b22")).toBeTruthy();
      expect(services.wallet.browserWallet?.id).toBe("io.rabby");
      expect(services.wallet.metaMask).toBe(false);
    } finally {
      window.removeEventListener("eip6963:requestProvider", answer);
    }
  });

  it("connected: the account opens its details, without automatic payments or the assistant limit", async () => {
    await renderWallet("0x0000000000000000000000000000000000000a11");
    fireEvent.click(await screen.findByRole("button", { name: /0x0000…0a11/ }));
    const details = document.getElementById("wallet-status")!;
    for (const text of ["Balance", "Network", "Chain", "Wallet", "MetaMask in this browser"]) expect(details.textContent).toContain(text);
    expect(details.textContent).not.toMatch(/Automatic payments|Assistant limit/);
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.getElementById("wallet-status")).toBeNull();
  });

  it("connected: says what the wallet can do here, and Change wallet opens the wallet choice", async () => {
    const { services } = await renderWallet("0x0000000000000000000000000000000000000a11");
    fireEvent.click(await screen.findByRole("button", { name: /0x0000…0a11/ }));
    const list = await screen.findByText("What it can do here");
    expect(list).toBeTruthy();
    // The list is read again once the wallet is restored: wait for the settled one.
    const rows = () => [...document.querySelectorAll("#wallet-support li")].map((li) => [li.getAttribute("data-feature"), li.getAttribute("data-support")]);
    await waitFor(() => expect(rows()).toContainEqual(["permissions", "yes"])); // MetaMask in this browser
    expect(rows()).toContainEqual(["payments", "yes"]);
    expect(services.wallet.metaMask).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Change wallet" }));
    expect(screen.getByRole("dialog", { name: "Connect a wallet" })).toBeTruthy();
  });

  it("while a request is open in the wallet, the choice says so and only that wallet can be picked", async () => {
    const rabby = new MockEip1193Provider({ account: null, chainId: 1 });
    const answer = () =>
      window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: { info: { uuid: "u2", rdns: "io.rabby", name: "Rabby Wallet", icon: "" }, provider: rabby } }));
    window.addEventListener("eip6963:requestProvider", answer);
    try {
      const { services } = await renderWallet("0x0000000000000000000000000000000000000a11");
      services.wallet.whileRequestOpen(() => true);
      fireEvent.click(await screen.findByRole("button", { name: /0x0000…0a11/ }));
      fireEvent.click(screen.getByRole("button", { name: "Change wallet" }));
      expect(screen.getByText("Finish the open request first")).toBeTruthy();
      expect(screen.getByText(/A request is open in MetaMask\. Confirm or reject it there first/)).toBeTruthy();
      expect((screen.getByRole("button", { name: "Use Rabby Wallet" }) as HTMLButtonElement).disabled).toBe(true);
      expect(services.wallet.browserWallet?.metaMask).toBe(true); // still the wallet the request is open in
    } finally {
      window.removeEventListener("eip6963:requestProvider", answer);
    }
  });

  it("on another network: shows the switch bar", async () => {
    await renderWallet("0x0000000000000000000000000000000000000a11", 1);
    expect(await screen.findByRole("button", { name: "Switch network in your wallet" })).toBeTruthy();
    expect(screen.getByText("Wrong network")).toBeTruthy();
  });

  it("a switch the wallet refuses: an error toast that says where test networks are hidden", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { services } = await renderWallet("0x0000000000000000000000000000000000000a11", 1);
    await act(async () => fireEvent.click(await screen.findByRole("button", { name: "Switch network in your wallet" })));
    expect(services.toasts.list()).toEqual([expect.objectContaining({ tone: "error", text: expect.stringContaining("(test networks may be hidden: in MetaMask, turn on Show test networks)") })]);
    vi.restoreAllMocks();
  });

  it("the account menu offers the other network: picking it saves the pick, asks the wallet to switch, starts a new chat and reloads", async () => {
    const { services } = await renderWallet("0x0000000000000000000000000000000000000a11");
    const reload = vi.spyOn(services, "reload").mockImplementation(() => {});
    const switchChain = vi.spyOn(services.core.walletAdapter!, "switchChain").mockResolvedValue();
    services.sessions.store.setCurrent("chat-1");
    fireEvent.click(await screen.findByRole("button", { name: /0x0000…0a11/ }));
    const current = screen.getByRole("button", { name: "Sepolia" }) as HTMLButtonElement;
    expect([current.disabled, current.getAttribute("aria-pressed")]).toEqual([true, "true"]);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Ethereum" })));
    expect(window.localStorage.getItem(NETWORK_KEY)).toBe("ethereum");
    expect(switchChain).toHaveBeenCalledWith(1, { chainName: "Ethereum", rpcUrl: "", currencySymbol: "ETH" });
    expect(services.sessions.store.current()).toBeNull();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("while a request is open in the wallet, the network cannot be changed", async () => {
    const { services } = await renderWallet("0x0000000000000000000000000000000000000a11");
    const reload = vi.spyOn(services, "reload").mockImplementation(() => {});
    services.wallet.whileRequestOpen(() => true);
    fireEvent.click(await screen.findByRole("button", { name: /0x0000…0a11/ }));
    expect((screen.getByRole("button", { name: "Ethereum" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Finish the request open in your wallet first/)).toBeTruthy();
    expect(reload).not.toHaveBeenCalled();
  });

  it("a wallet on another network the page offers: Use it in ETHPS saves it and reloads, without asking the wallet", async () => {
    const { services, metamask } = await renderWallet("0x0000000000000000000000000000000000000a11", 1);
    const reload = vi.spyOn(services, "reload").mockImplementation(() => {});
    const switchChain = vi.spyOn(services.core.walletAdapter!, "switchChain");
    expect(await screen.findByText(/Your wallet is on Ethereum, but ETHPS is set to Sepolia/)).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Use Ethereum in ETHPS" })));
    expect(window.localStorage.getItem(NETWORK_KEY)).toBe("ethereum");
    expect(switchChain).not.toHaveBeenCalled();
    expect(metamask.chainId).toBe(1);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("a wallet on a network the page does not offer: only the switch back", async () => {
    await renderWallet("0x0000000000000000000000000000000000000a11", 10);
    expect(await screen.findByText(/Your wallet is on chain 10/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /in ETHPS$/ })).toBeNull();
  });
});

