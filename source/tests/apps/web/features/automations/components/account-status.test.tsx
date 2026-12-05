// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import type { Grant } from "../../../../../../packages/core/permissions/index.js";
import { AccountStatus } from "@/features/automations/components/account-status";
import type { StoredGrant } from "@/features/transfers/lib/automation";
import type { AccountKind, PermissionsModel } from "@/features/transfers/lib/permissions";
import { PRIYA } from "../../../fixtures";
import { act, fireEvent, renderWithApp, screen, testServices, within } from "../../../test-utils";

const USER = "0x0000000000000000000000000000000000000a11";
const KEY = "0x00000000000000000000000000000000000000b0";
const OLD_KEY = "0x00000000000000000000000000000000000000c0";
const NOW = Math.floor(Date.now() / 1000);
const chain = (over: object = {}) => ({ revoked: false, paused: false, available: 10n ** 15n, accountUpgraded: true, accountCode: "0x" as const, codeMismatches: [], ...over });

const saved = (hash: string, over: Partial<Grant> = {}): StoredGrant => ({
  grant: {
    account: USER,
    sessionAccount: KEY,
    delegationHash: hash,
    asset: { kind: "native" },
    periodAmount: 3n * 10n ** 15n,
    periodSeconds: 7 * 86_400,
    startTime: NOW - 3600,
    expiry: NOW + 30 * 86_400,
    payees: [PRIYA],
    ...over,
  } as unknown as Grant,
  request: {} as StoredGrant["request"],
  createdAt: 0,
  notes: [],
});

/** Only what the cards read; no wallet or network. */
function fakeModel(
  grants: StoredGrant[],
  state: [string, ReturnType<typeof chain>][],
  session: string | null = KEY,
  accountKind: AccountKind = "smart",
  gas: { balance: bigint | null; fee: bigint | null } = { balance: 5n * 10n ** 15n, fee: 10n ** 15n },
) {
  return {
    account: USER,
    accountKind,
    session: session ? { address: session } : null,
    sessionBalance: gas.balance,
    feePerPayment: gas.fee,
    paymentsCovered: gas.balance !== null && gas.fee ? Number(gas.balance / gas.fee) : null,
    busy: null,
    message: null,
    chainState: new Map(state),
    mine: () => grants,
    run: vi.fn(),
  } as unknown as PermissionsModel;
}

async function renderCards(model: PermissionsModel) {
  const { services } = await testServices();
  renderWithApp(<AccountStatus permissions={model} />, services);
  await act(() => services.start());
  return screen.getByRole("region", { name: "Permissions you granted" });
}

async function renderKeyCard(model: PermissionsModel) {
  await renderCards(model);
  return screen.getByRole("region", { name: "Session key" });
}

describe("Permissions you granted (Settings)", () => {
  it("lists the saved permissions for this key, with ended and revoked ones folded away", async () => {
    const live = saved("0x01");
    const revoked = saved("0x02");
    const ended = saved("0x03", { expiry: NOW - 60 });
    const card = await renderCards(fakeModel([live, revoked, ended], [["0x01", chain()], ["0x02", chain({ revoked: true })], ["0x03", chain()]]));
    expect(within(card).getAllByText("0.003 ETH")).toHaveLength(3);
    expect(card.querySelectorAll("[data-grant]")).toHaveLength(3);
    expect(within(card).getByText("Ended or revoked (2)")).toBeTruthy();
    expect(within(card).queryByText(/does not have the key/)).toBeNull();
    expect(within(card).queryByText(/None yet/)).toBeNull();
  });

  it("says plainly when this browser no longer has the key a live permission was granted to", async () => {
    const card = await renderCards(fakeModel([saved("0x01", { sessionAccount: OLD_KEY } as Partial<Grant>), saved("0x02")], [["0x01", chain()], ["0x02", chain()]]));
    expect(within(card).getByText("ETHPS on this computer does not have the key for one permission")).toBeTruthy();
    expect(within(card).getByText(/Your wallet's money is safe/)).toBeTruthy();
    expect(within(card).getByText("Other key")).toBeTruthy();
  });

  it("with the key gone (site data cleared), every live permission is for another key", async () => {
    const card = await renderCards(fakeModel([saved("0x01"), saved("0x02")], [["0x01", chain()], ["0x02", chain()]], null));
    expect(within(card).getByText("ETHPS on this computer does not have the key for 2 permissions")).toBeTruthy();
  });

  it("says where a new permission will show when there is none", async () => {
    const card = await renderCards(fakeModel([], []));
    expect(within(card).getByText(/None yet\. The one you ask MetaMask for below shows here, and you can revoke it here at any time\./)).toBeTruthy();
  });
});

describe("Adding gas money (Settings)", () => {
  it("lets the user pick an amount by payments or type one, and says what it covers before sending", async () => {
    const model = fakeModel([], [], KEY, "smart", { balance: 0n, fee: 10n ** 15n });
    const card = await renderKeyCard(model);
    fireEvent.click(within(card).getByRole("button", { name: "Add gas money" }));
    // Suggested: 3 payments' worth.
    const input = within(card).getByLabelText("Gas money to add, in ETH") as HTMLInputElement;
    expect(input.value).toBe("0.003");
    expect(within(card).getByText(/Adds about 3 payments, so the key covers about 3 payments/)).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: /^1 payment/ }));
    expect(input.value).toBe("0.001");
    fireEvent.change(input, { target: { value: "0.0004" } });
    expect(within(card).getByText(/Still not enough for one automatic payment/)).toBeTruthy();
    fireEvent.change(input, { target: { value: "1" } });
    expect(within(card).getByText(/At most 0.05 ETH at a time/)).toBeTruthy();
    expect((within(card).getByRole("button", { name: "Send to the key" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(input, { target: { value: "0.002" } });
    fireEvent.click(within(card).getByRole("button", { name: "Send 0.002 ETH to the key" }));
    expect(model.run).toHaveBeenCalledWith("key", expect.any(Function));
  });
});

// Keys are kept by the chat server by default (wallet.server_session_keys), which the test page uses too.
describe("Session key (Settings)", () => {
  it("explains the key in the info tip beside its title, which describes the info button", async () => {
    const card = await renderKeyCard(fakeModel([], []));
    const info = within(card).getByRole("button", { name: "What is a session key?" });
    const tip = document.getElementById(info.getAttribute("aria-describedby")!)!;
    expect(tip.getAttribute("role")).toBe("tooltip");
    expect(tip.textContent).toContain("Your session key enables the automatic payments you authorize in MetaMask, within the limits you set for amounts, recipients and duration.");
    expect(tip.textContent).toContain("It holds only a small amount of ETH for network fees — never your main funds.");
    expect(tip.textContent).toContain("Stored locally on this device. Never send funds to this address.");
    expect(within(card).getByText(/^Key address/)).toBeTruthy();
  });

  it("offers gas money once the account is MetaMask's smart account", async () => {
    const card = await renderKeyCard(fakeModel([], [], KEY, "smart", { balance: 0n, fee: 10n ** 15n }));
    expect(within(card).getByRole("button", { name: "Add gas money" })).toBeTruthy();
    expect(within(card).getByText("No gas money")).toBeTruthy();
    expect(within(card).queryByText(/Upgrade your account/)).toBeNull();
  });

  it("once funded, says how many payments the gas money covers and offers more, not the first step again", async () => {
    // 0.005 ETH at 0.001 ETH a payment.
    const card = await renderKeyCard(fakeModel([], []));
    expect(within(card).getByText(/covers about 5 payments/)).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Add more gas money" })).toBeTruthy();
    expect(within(card).queryByRole("button", { name: "Add gas money" })).toBeNull();
    expect(within(card).queryByText("Ready")).toBeNull();
  });

  it("gas money below one payment's fee is not enough, and says payments wait", async () => {
    const card = await renderKeyCard(fakeModel([], [], KEY, "smart", { balance: 10n ** 14n, fee: 10n ** 15n }));
    expect(within(card).getByText("Not enough gas money")).toBeTruthy();
    expect(within(card).getByText(/not enough for one payment, so payments wait for you/)).toBeTruthy();
  });

  it("keeps the return and delete buttons plain, and explains them in the info tip beside them", async () => {
    const card = await renderKeyCard(fakeModel([], []));
    expect(within(card).getByRole("button", { name: "Return gas funds to my wallet" })).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Delete this key" })).toBeTruthy();
    const info = within(card).getByRole("button", { name: "About returning gas funds and deleting the key" });
    const tip = document.getElementById(info.getAttribute("aria-describedby")!)!;
    expect(tip.textContent).toContain("Automatic payments will pause until you add gas funds again.");
    expect(tip.textContent).toContain("its on-chain permissions remain active until they expire or you revoke them under Permissions you granted.");
    expect(tip.textContent).toContain("ETHPS will create a new key when needed.");
  });

  it("before the upgrade, shows only the line saying to upgrade first, not a button to send gas money", async () => {
    const card = await renderKeyCard(fakeModel([], [], KEY, "plain"));
    expect(within(card).queryByRole("button", { name: /gas money$/ })).toBeNull();
    expect(within(card).getByText(/Upgrade your account to MetaMask's smart account first/)).toBeTruthy();
    expect(within(card).getByText("Upgrade first")).toBeTruthy();
  });

  it("an account that can never use permissions gets no gas button, and is told why", async () => {
    const card = await renderKeyCard(fakeModel([], [], KEY, "other-delegate"));
    expect(within(card).queryByRole("button", { name: /gas money$/ })).toBeNull();
    expect(within(card).getByText(/This account cannot use MetaMask permissions/)).toBeTruthy();
    expect(within(card).queryByText(/Upgrade your account/)).toBeNull();
  });
});
