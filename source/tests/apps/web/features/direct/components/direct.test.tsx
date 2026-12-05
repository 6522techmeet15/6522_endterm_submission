// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import type { CheckOutcome, ProposeOutcome, SwapReviewInfo, TransferReview } from "../../../../../../packages/core/controller/access-controller.js";
import { DirectView } from "@/features/direct/components/direct";
import type { DirectMode } from "@/features/direct/lib/direct-form";
import { NETWORK } from "@/lib/config";
import type { Services } from "@/providers/services";
import { PRIYA, RAHUL } from "../../../fixtures";
import { act, fireEvent, renderWithApp, screen, testServices } from "../../../test-utils";

async function renderDirect(connected = true, before: (s: Services, metamask: Awaited<ReturnType<typeof testServices>>["metamask"]) => void = () => {}, mode: DirectMode = "send") {
  const { services, metamask } = connected ? await testServices() : await testServices(null);
  before(services, metamask);
  renderWithApp(<DirectView mode={mode} />, services);
  await act(() => services.start());
  return services;
}

const HOSTILE = `<img src=x onerror="alert(1)">`;
const result = () => document.getElementById("direct-result")!;
const options = (id: string) => [...document.querySelectorAll(`#${id} option`)].map((o) => (o as HTMLOptionElement).value);

/** Fills the Send form, stubs the controller's answer and presses `button`; returns the result's text. */
async function sendOutcome(method: "checkTransferFromUser" | "proposeTransferFromUser", out: unknown, recipient = "Rahul") {
  const services = await renderDirect();
  vi.spyOn(services.core.controller!, method).mockResolvedValue(out as never);
  fireEvent.change(document.getElementById("direct-recipient")!, { target: { value: recipient } });
  fireEvent.change(document.getElementById("direct-amount")!, { target: { value: "0.1" } });
  // A check runs on Enter (the form's submit); Review creates the proposal.
  await act(async () => (method === "checkTransferFromUser" ? fireEvent.submit(document.getElementById("direct-form")!) : fireEvent.click(document.querySelector('[data-action="direct-propose"]')!)));
  return result();
}

async function swapOutcome(method: "checkSwapFromUser" | "proposeSwapFromUser", out: unknown, receive = "TDAI") {
  const services = await renderDirect(true, () => {}, "swap");
  vi.spyOn(services.core.controller!, method).mockResolvedValue(out as never);
  if (receive !== "TDAI") document.getElementById("direct-receive")!.append(new Option(receive));
  fireEvent.change(document.getElementById("direct-receive")!, { target: { value: receive } });
  fireEvent.change(document.getElementById("direct-swap-amount")!, { target: { value: "0.1" } });
  await act(async () => (method === "checkSwapFromUser" ? fireEvent.submit(document.getElementById("direct-swap-form")!) : fireEvent.click(document.querySelector('[data-action="direct-swap-propose"]')!)));
  return result();
}

describe("DirectView", () => {
  it("says to connect first when no wallet is connected", async () => {
    await renderDirect(false);
    expect(await screen.findByText("Connect your wallet first")).toBeTruthy();
  });

  it("asks for missing values in plain words; Enter checks and never proposes", async () => {
    const services = await renderDirect();
    const propose = vi.spyOn(services.core.controller!, "proposeTransferFromUser");
    await act(async () => fireEvent.submit(document.getElementById("direct-form")!));
    expect(await screen.findByText("Something is missing")).toBeTruthy();
    expect(screen.getByText("Fill in the recipient.")).toBeTruthy();
    expect(propose).not.toHaveBeenCalled();
  });
});

describe("the Direct form", () => {
  it("lists the contacts and the trusted tokens, with the network's currency first, and starts empty", async () => {
    await renderDirect(true, (s) => s.contacts.save([{ name: "Rahul", address: RAHUL }] as never));
    expect(options("direct-contacts")).toEqual(["Rahul"]);
    expect(options("direct-asset")[0]).toBe("ETH");
    expect(document.querySelector("#direct-asset option")?.textContent).toBe(NETWORK.currencySymbol);
    expect(options("direct-asset").length).toBeGreaterThan(1);
    expect([...document.querySelectorAll<HTMLInputElement>("#direct-form input")].map((i) => i.value)).toEqual(["", ""]);
    expect(document.querySelector('[data-action="direct-propose"]')).toBeTruthy();
  });

  it("shows a contact's name as text, never as markup", async () => {
    await renderDirect(true, (s) => s.contacts.save([{ name: HOSTILE, address: PRIYA }] as never));
    expect(document.querySelector("#direct-panel img")).toBeNull();
    expect(options("direct-contacts")).toEqual([HOSTILE]);
  });

  it("says to switch to the app's network", async () => {
    await renderDirect(true, (_s, metamask) => metamask.switchChain(NETWORK.chainId + 1));
    expect(await screen.findByText(`Switch your wallet to ${NETWORK.name}, then check again.`)).toBeTruthy();
  });

  it("says proposals are paused", async () => {
    const { services } = await testServices();
    await act(() => services.start());
    vi.spyOn(services.core.controller!, "proposalPause").mockReturnValue({ paused: true } as never);
    renderWithApp(<DirectView mode="send" />, services);
    expect(await screen.findByText("Proposals are paused")).toBeTruthy();
  });
});

describe("Direct results", () => {
  const checks = [
    { id: "balance_sufficient", status: "pass", message: "Balance covers the amount and fee." },
    { id: "policy_spending_limit", status: "fail", message: `Over the limit ${HOSTILE}` },
    { id: "policy_recipient_allowlist", status: "skipped", message: "No allowlist." },
  ];

  it("a passed check says nothing was created yet", async () => {
    expect((await sendOutcome("checkTransferFromUser", { status: "passed", checks: checks.slice(0, 1), preview: {} })).textContent).toContain("Nothing has been created yet");
  });

  it("a failed check lists the checks as text, without the skipped ones", async () => {
    const out = await sendOutcome("checkTransferFromUser", { status: "failed", checks, preview: {} });
    expect(out.textContent).toContain("Some checks failed");
    expect(out.textContent).toContain(`Over the limit ${HOSTILE}`);
    expect(out.querySelector("img")).toBeNull();
    expect(out.textContent).not.toContain("No allowlist.");
  });

  it("missing values are asked for in plain words, naming an unknown contact, never with the model's questions", async () => {
    const out = await sendOutcome("checkTransferFromUser", { status: "needs_clarification", missing: ["recipient", "amount"], questions: ["Ask the user for the address."], reasons: [] }, "Priya");
    expect(out.textContent).toContain('"Priya" is not one of your contacts');
    expect(out.textContent).toContain("Fill in the amount.");
    expect(out.textContent).not.toContain("Ask the user");
  });

  it("an invalid form shows the controller's own message as text", async () => {
    const out = await sendOutcome("checkTransferFromUser", { status: "invalid", error: { code: "INVALID_ARGUMENTS", message: `Bad ${HOSTILE}` } });
    expect(out.querySelector("img")).toBeNull();
    expect(out.textContent).toContain(`Bad ${HOSTILE}`);
  });

  it("a created proposal points to the approval window", async () => {
    const out = { status: "awaiting_user_approval", review: {} as TransferReview, message: "" } satisfies ProposeOutcome;
    expect((await sendOutcome("proposeTransferFromUser", out)).textContent).toContain("Review it in the approval window");
  });

  it("a paused controller says no proposal was created", async () => {
    const out = { status: "invalid", error: { code: "PROPOSALS_PAUSED", message: "Proposals are paused." } } as ProposeOutcome;
    expect((await sendOutcome("proposeTransferFromUser", out)).textContent).toContain("No proposal was created");
  });

  it("a rejected proposal says it cannot be approved", async () => {
    expect((await sendOutcome("proposeTransferFromUser", { status: "rejected_by_checks", review: { checks }, message: "" })).textContent).toContain("cannot be approved");
  });
});

describe("Direct swap", () => {
  const side = (symbol: string | null, native = false) => ({ native, address: null, trusted: true, symbol, name: null, decimals: 18 });
  const exactIn = {
    mode: "exact_input", tokenIn: side(null, true), tokenOut: side("TDAI"), amountIn: "0.1", amountInRaw: "1", quotedAmountOut: "298.5", quotedAmountOutRaw: "1",
    minAmountOut: "297.0", minAmountOutRaw: "1", slippage: "0.5%", slippageBps: 50, poolFee: "0.3%", router: "0x01", recipient: "0x02", deadline: "",
  } as unknown as SwapReviewInfo;
  const approval = { token: { symbol: "TDAI" }, amount: "150.75", mayLeaveAllowance: true };

  it("has ETH first to pay and a token first to receive, and no app-set fields", async () => {
    await renderDirect(true, () => {}, "swap");
    expect(options("direct-pay")[0]).toBe("ETH");
    expect(options("direct-receive").at(-1)).toBe("ETH");
    expect(options("direct-receive")[0]).not.toBe("ETH");
    const names = [...document.querySelectorAll("#direct-swap-form [name]")].map((e) => e.getAttribute("name"));
    expect(names).toEqual(["pay", "receive", "amount", "side"]);
  });

  it("a passed check shows the quote, the slippage and the pool fee", async () => {
    const out = await swapOutcome("checkSwapFromUser", { status: "passed", checks: [], preview: { swap: exactIn } });
    expect(out.textContent).toContain("receive at least 297.0 TDAI");
    expect(out.textContent).toContain("Slippage limit 0.5%");
    expect(out.textContent).toContain("Nothing has been created yet");
  });

  it("a token swap that needs permission first explains the two steps", async () => {
    const out = await swapOutcome("checkSwapFromUser", { status: "passed", checks: [], preview: { approval } });
    expect(out.textContent).toContain("Uniswap first needs your permission");
    expect(out.textContent).toContain("150.75 TDAI");
    expect(out.textContent).toContain("press Review again");
    expect(out.textContent).toContain("stays allowed afterwards");
  });

  it("creating the permission keeps the sheet and the typed swap: onProposed is not called and the amount stays", async () => {
    const { services } = await testServices();
    const onProposed = vi.fn();
    renderWithApp(<DirectView mode="swap" onProposed={onProposed} />, services);
    await act(() => services.start());
    vi.spyOn(services.core.controller!, "proposeSwapFromUser").mockResolvedValue({ status: "awaiting_user_approval", review: { approval }, message: "" } as never);
    fireEvent.change(document.getElementById("direct-swap-amount")!, { target: { value: "0.1" } });
    await act(async () => fireEvent.click(document.querySelector('[data-action="direct-swap-propose"]')!));
    expect(onProposed).not.toHaveBeenCalled();
    expect((document.getElementById("direct-swap-amount") as HTMLInputElement).value).toBe("0.1");
    expect(result().textContent).toContain("Step 1 of 2");
  });


  it("creating the permission says Step 1 of 2", async () => {
    expect((await swapOutcome("proposeSwapFromUser", { status: "awaiting_user_approval", review: { approval }, message: "" })).textContent).toContain("Step 1 of 2");
  });

  it("a created swap points to the approval window", async () => {
    expect((await swapOutcome("proposeSwapFromUser", { status: "awaiting_user_approval", review: { swap: exactIn }, message: "" })).textContent).toContain("Swap proposal created");
  });

  it("missing values are asked for in plain words, never with the model's questions", async () => {
    const out = await swapOutcome("checkSwapFromUser", { status: "needs_clarification", missing: ["tokenOut", "amountIn"], questions: ["Ask the user which one they mean."], reasons: [] }, "XYZ");
    expect(out.textContent).toContain('"XYZ" is not on the trusted token list.');
    expect(out.textContent).toContain("Fill in the amount.");
    expect(out.textContent).not.toContain("Ask the user");
  });

  it("shows the controller's messages and token labels as text, never as markup", async () => {
    const invalid = await swapOutcome("checkSwapFromUser", { status: "invalid", error: { code: "INVALID_ARGUMENTS", message: HOSTILE } } satisfies CheckOutcome);
    expect(invalid.querySelector("img")).toBeNull();
    expect(invalid.textContent).toContain(HOSTILE);
  });

  it("shows a hostile token label as text", async () => {
    const out = await swapOutcome("checkSwapFromUser", { status: "passed", checks: [], preview: { swap: { ...exactIn, tokenOut: side(HOSTILE) } } });
    expect(out.querySelector("img")).toBeNull();
    expect(out.textContent).toContain(HOSTILE);
  });
});
