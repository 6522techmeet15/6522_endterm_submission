// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import type { BatchReview, TransferReview } from "../../../../../../packages/core/controller/access-controller.js";
import type { IntentField } from "../../../../../../packages/core/intent/layer.js";
import { ApprovalDeck } from "@/features/transfers/components/approvals";
import type { Approvals, OverlayItem } from "@/features/transfers/lib/approvals";
import type { Services } from "@/providers/services";
import { ApprovalsProvider, ServicesProvider } from "@/providers/services-provider";
import { group, payment, PRIYA, RAHUL } from "../../../fixtures";
import { fireEvent, render, screen } from "../../../test-utils";

type Ticks = Record<string, IntentField[]>;

function renderDialog(item: OverlayItem, { ticks = {} as Ticks, items = [item], batchSupport = "none", leftOut = [] as string[] } = {}) {
  const approvals = {
    current: () => ({ item, position: 1, total: 1 }),
    items: () => items,
    deck: () => items,
    batchSupport,
    busy: null,
    ticks: (id: string) => new Set(ticks[id] ?? []),
    leftOut: () => new Set(leftOut),
    toggleRow: vi.fn(),
    tickAllRows: vi.fn(),
    cancelGroup: vi.fn(),
    cardContext: (r: TransferReview, inGroup = false) => ({ confirmed: new Set(ticks[r.proposalId] ?? []), busy: false, locked: false, turnInProgress: false, localChain: true, now: Date.now(), inGroup }),
    later: vi.fn(),
    sendGroup: vi.fn(async () => {}),
    tickGroupField: vi.fn(),
    payOneByOne: vi.fn(async () => {}),
    declineOneByOne: vi.fn(),
    createGroup: vi.fn(async () => {}),
    changes: { subscribe: () => () => {}, version: () => 0 },
  } as unknown as Approvals;
  const services = { addressBook: { entries: () => [{ name: "Rahul", address: RAHUL }] } } as unknown as Services;
  const view = render(
    <ServicesProvider services={services}>
      <ApprovalsProvider approvals={approvals}>
        <ApprovalDeck />
      </ApprovalsProvider>
    </ServicesProvider>,
  );
  return { approvals, ...view };
}

const showGroup = (g: BatchReview, ticks: Ticks = {}, leftOut: string[] = []) => renderDialog({ kind: "group", key: g.batchId, group: g }, { ticks, leftOut });
const groupCard = () => document.getElementById("group-g1")!;
const groupTick = (field: string) => document.querySelector<HTMLInputElement>(`input[data-action="group-tick"][data-confirm="${field}"]`);
const send = () => screen.getByRole("button", { name: "Send together" }) as HTMLButtonElement;

describe("group card", () => {
  it("lists every payment and the total, names as text, with Send together bound to the digest shown", () => {
    const { approvals } = showGroup(group());
    expect(groupCard().querySelector(".transfer-kind")?.textContent).toBe("2 payments together");
    expect(groupCard().textContent).toContain("0.3 ETH");
    expect(groupCard().textContent).toContain("0.2 ETH to Priya <b>");
    expect(groupCard().querySelector("b")).toBeNull();
    expect(send().disabled).toBe(false);
    expect(send().dataset).toMatchObject({ action: "group-send", groupId: "g1", digest: "sha256:group" });
    fireEvent.click(send());
    expect(approvals.sendGroup).toHaveBeenCalledWith("g1", "sha256:group");
  });

  it("names the payments' network on the card", () => {
    showGroup(group({ members: [payment("a", { networkName: "Ethereum", chainId: 1 }), payment("b", { networkName: "Ethereum", chainId: 1 })] }));
    const network = [...groupCard().querySelectorAll("dt")].find((dt) => dt.textContent === "Network");
    expect(network?.nextElementSibling?.textContent).toBe("Ethereum");
  });

  it("disables Send together when a group check fails, and says why", () => {
    showGroup(group({ canProceed: false, checks: [{ id: "batch_eth_total", status: "fail", message: "Not enough ETH for both." }] }));
    expect(screen.getByText("Not enough ETH for both.")).toBeTruthy();
    expect(send().disabled).toBe(true);
  });

  it("needs each payment's ticks before Send together", () => {
    const needsTick = group({ members: [payment("a", { requiredConfirmations: [{ field: "amount", prompt: "Confirm 0.1 ETH" }] }), payment("b")] });
    const { unmount } = showGroup(needsTick);
    expect(groupTick("amount")).toBeTruthy();
    expect(send().disabled).toBe(true);
    unmount();
    showGroup(needsTick, { a: ["amount"] });
    expect(send().disabled).toBe(false);
  });

  it("warns about MetaMask's account upgrade", () => {
    showGroup(group({ upgradeRequired: true }));
    expect(screen.getByText("MetaMask will ask to upgrade your account first")).toBeTruthy();
  });

  it("shows a saved contact's name for a payment proposed by address", () => {
    showGroup(group({ members: [payment("a", { recipientName: undefined } as unknown as Partial<TransferReview>), payment("b")] }));
    expect(groupCard().querySelector("li")?.textContent).toContain("0.1 ETH to Rahul");
  });
});

describe("the offer to combine waiting payments", () => {
  it("names every payment that can be combined, once under the deck, and mentions the smart-account switch", () => {
    const [a, b] = [payment("a", { recipient: RAHUL }), payment("b", { recipient: PRIYA, recipientName: "Priya" })] as const;
    const single = (r: TransferReview): OverlayItem => ({ kind: "single", key: r.proposalId, review: r });
    const { approvals } = renderDialog(single(a), { items: [single(a), single(b)], batchSupport: "ready" });
    const combine = screen.getByRole("button", { name: "Combine Rahul and Priya" });
    expect(screen.getAllByRole("button", { name: /^Combine/ })).toHaveLength(1);
    expect(combine.title).toContain("MetaMask smart account");
    fireEvent.click(combine);
    expect(approvals.createGroup).toHaveBeenCalled();
  });
});

describe("held automatic payments: the user is asked", () => {
  it("asks with an explicit yes and an explicit no, naming every payment, and says nothing was paid", () => {
    const held = (id: string) =>
      payment(id, { state: "auto_authorised", execution: { mode: "automatic", reasons: [], checks: [], heldForUser: "The permission refused paying these together." } } as Partial<TransferReview>);
    const { approvals } = renderDialog({ kind: "held", key: "held", reviews: [held("a"), held("b")] });
    expect(screen.getByText("2 automatic payments could not be paid together. Nothing was paid.")).toBeTruthy();
    expect(screen.getByText("The permission refused paying these together.")).toBeTruthy();
    expect(screen.getAllByText("a transfer of 0.1 ETH to Rahul")).toHaveLength(2);
    const yes = screen.getByRole("button", { name: "Yes, pay them one at a time" });
    const no = screen.getByRole("button", { name: "No, I will approve each" });
    expect([yes.dataset, no.dataset]).toMatchObject([{ action: "auto-one-by-one", ids: "a,b" }, { action: "auto-decline", ids: "a,b" }]);
    fireEvent.click(yes);
    expect(approvals.payOneByOne).toHaveBeenCalledWith(["a", "b"]);
    fireEvent.click(no);
    expect(approvals.declineOneByOne).toHaveBeenCalledWith(["a", "b"]);
  });
});

describe("a group of document payments", () => {
  const doc = [
    { field: "recipient", prompt: "The recipient comes from a document I shared." },
    { field: "amount", prompt: "The amount comes from a document I shared." },
  ] as TransferReview["requiredConfirmations"];
  const docGroup = () => group({ createdBy: "turn", members: [payment("a", { requiredConfirmations: doc }), payment("b", { recipient: PRIYA, requiredConfirmations: doc })] });

  it("asks two ticks for the whole group, one for every recipient and one for every amount, not one per payment", () => {
    const { approvals } = showGroup(docGroup());
    expect(screen.getByText("These payments come from a document: check them yourself")).toBeTruthy();
    expect(groupCard().querySelectorAll('input[data-action="group-tick"]')).toHaveLength(2);
    // The payments' own cards ask nothing: the group card asks once.
    expect(document.querySelectorAll("#approval-body input[data-confirm]:not([data-action])")).toHaveLength(0);
    expect(groupTick("recipient")?.dataset.groupId).toBe("g1");
    expect(send().disabled).toBe(true);
    fireEvent.click(groupTick("recipient")!);
    expect(approvals.tickGroupField).toHaveBeenCalledWith("g1", "recipient", true);
    fireEvent.click(groupTick("amount")!);
    expect(approvals.tickGroupField).toHaveBeenCalledWith("g1", "amount", true);
  });

  it("shows a group tick as ticked only once every payment has it, and enables Send together then", () => {
    const { unmount } = showGroup(docGroup(), { a: ["recipient", "amount"], b: ["amount"] });
    expect(groupTick("recipient")?.checked).toBe(false);
    expect(groupTick("amount")?.checked).toBe(true);
    expect(send().disabled).toBe(true);
    unmount();
    showGroup(docGroup(), { a: ["recipient", "amount"], b: ["recipient", "amount"] });
    expect(groupTick("recipient")?.checked).toBe(true);
    expect(send().disabled).toBe(false);
  });

  it("asks nothing when no payment in the group came from a document", () => {
    showGroup(group());
    expect(groupCard().querySelector('input[data-action="group-tick"]')).toBeNull();
  });
});

describe("a group card's rows can be unticked (#410)", () => {
  const ONE = 10n ** 18n;
  // Rahul 0.1, Priya 0.2, Rahul 0.3 from 0.45 ETH with a 0.01 fee: payment 3 is short until one is unticked.
  const three = (balance: bigint) =>
    group({
      memberIds: ["a", "b", "c"],
      members: [payment("a"), payment("b", { recipient: PRIYA, recipientName: "Priya", amountEth: "0.2" }), payment("c", { amountEth: "0.3" })],
      canProceed: false,
      checks: [{ id: "batch_eth_total", status: "fail", message: "Not enough ETH for all three." }],
      feasibility: {
        rows: [
          { id: "a", spends: [{ asset: "ETH", amount: String(ONE / 10n) }] },
          { id: "b", spends: [{ asset: "ETH", amount: String(ONE / 5n) }] },
          { id: "c", spends: [{ asset: "ETH", amount: String((ONE * 3n) / 10n) }] },
        ],
        balances: { ETH: String(balance) },
        feeWei: String(ONE / 100n),
        assets: { ETH: { label: "ETH", decimals: 18 } },
      },
    });
  const rows = () => [...groupCard().querySelectorAll<HTMLInputElement>('[data-action="group-row"]')];

  it("has a tick box per payment; unticking one tells the approvals", () => {
    const { approvals } = showGroup(three(ONE));
    expect(rows().map((r) => [r.dataset.id, r.checked])).toEqual([["a", true], ["b", true], ["c", true]]);
    fireEvent.click(rows()[1]!);
    expect(approvals.toggleRow).toHaveBeenCalledWith("g1", "b", false);
  });

  it("marks the payment that cannot be paid and the ones after it, live, and keeps Send off", () => {
    showGroup(three((ONE * 45n) / 100n));
    expect([...groupCard().querySelectorAll("li[data-row-status]")].map((li) => (li as HTMLElement).dataset.rowStatus)).toEqual(["ok", "ok", "short"]);
    expect(groupCard().textContent).toContain("Not enough ETH left for this one");
    expect(send().disabled).toBe(true);
  });

  it("with the short payment's way cleared, Send selected sends the digest shown and says what is left", () => {
    const { approvals } = showGroup(three((ONE * 45n) / 100n), {}, ["b"]);
    expect([...groupCard().querySelectorAll("li[data-row-status]")].map((li) => (li as HTMLElement).dataset.rowStatus)).toEqual(["ok", "left_out", "ok"]);
    const selected = screen.getByRole("button", { name: "Send selected (2)" }) as HTMLButtonElement;
    expect(selected.dataset.action).toBe("group-send-selected");
    expect(selected.disabled).toBe(false);
    expect(groupCard().textContent).toContain("0.04 ETH");
    expect(groupCard().textContent).toContain("recorded as rejected");
    fireEvent.click(selected);
    expect(approvals.sendGroup).toHaveBeenCalledWith("g1", "sha256:group");
  });

  it("a page of a larger request says which part it is and offers Cancel remaining", () => {
    const { approvals } = showGroup(group({ request: { requestId: "r1", page: 1, pages: 3, queuedIds: ["x"], total: 23, state: "open" } }));
    expect(groupCard().querySelector(".transfer-kind")?.textContent).toBe("2 payments together · part 1 of 3");
    expect(groupCard().textContent).toContain("Your request has 23 payments");
    fireEvent.click(screen.getByRole("button", { name: "Cancel remaining" }));
    expect(approvals.cancelGroup).toHaveBeenCalledWith("g1");
  });
});
