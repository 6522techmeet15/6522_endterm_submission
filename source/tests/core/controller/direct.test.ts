import { getAddress } from "ethers";
import { describe, expect, it } from "vitest";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { MockEip1193Provider } from "../../helpers/mock-eip1193.js";
import { mockErc20 } from "../../helpers/mock-erc20.js";
import { NETWORKS } from "../../../packages/shared/config/networks.js";
import type { AuditEvent } from "../../../packages/core/audit/events.js";
import { DIRECT_FORM_VERSION, formToArgs, swapFormToArgs, type UserSwapForm, type UserTransferForm } from "../../../packages/core/intent/form.js";
import { UNISWAP } from "../../../packages/shared/config/uniswap.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import { TokenRegistry } from "../../../packages/core/permissions/token-registry.js";
import { AccessController, type CheckOutcome, type ProposeOutcome, type TransferReview } from "../../../packages/core/controller/access-controller.js";
import { createIntentLayerV12 } from "../../../packages/core/intent/index.js";
import { createPassthroughIntentLayer } from "../../helpers/passthrough-intent-layer.js";

/**
 * Direct mode (issue #22): the user enters a transfer in the app's own form, with no model.
 * The form must get exactly the checks a model's proposal gets, must be marked as the user's own,
 * and must not be reachable through the agent's port.
 */

const SENDER = getAddress("0x0000000000000000000000000000000000000a11");
const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const STRANGER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const TUSD = "0x700b6A60ce7EaaEA56F065753d8dcB9653dbAD35"; // listed, 6 decimals, cap 1000
const DAI = getAddress("0x00000000000000000000000000000000000000d1"); // listed, 18 decimals, cap 1
const UNLISTED = getAddress("0x00000000000000000000000000000000000000e7");
const ONE_ETH = 10n ** 18n;

interface SetupOptions {
  /** The shipped intent layer; otherwise the test-only passthrough layer. */
  readonly currentLayer?: boolean;
  readonly balanceWei?: bigint;
  readonly walletChainId?: number;
  readonly userRequest?: string;
  /** Give the controller the trusted Anvil Uniswap config (the mock wallet still cannot quote). */
  readonly uniswap?: boolean;
}

function setup(opts: SetupOptions = {}) {
  const clock = { now: 1_000_000 };
  const provider = new MockEip1193Provider({
    account: SENDER,
    balances: { [SENDER]: opts.balanceWei ?? 10n * ONE_ETH },
    ...(opts.walletChainId !== undefined ? { chainId: opts.walletChainId } : {}),
  });
  provider.contracts.set(TUSD.toLowerCase(), mockErc20({ name: "Test USD", symbol: "TUSD", decimals: 6, balances: { [SENDER]: 500_000_000n } }));
  provider.contracts.set(DAI.toLowerCase(), mockErc20({ name: "Dai", symbol: "DAI", decimals: 18, balances: { [SENDER]: 5n * ONE_ETH } }));
  provider.contracts.set(UNLISTED.toLowerCase(), mockErc20({ name: "Other", symbol: "OTH", decimals: 6, balances: { [SENDER]: 9_000_000n } }));
  const audit: AuditEvent[] = [];
  let id = 0;
  const controller = new AccessController({
    intentLayer: opts.currentLayer ? createIntentLayerV12() : createPassthroughIntentLayer(),
    wallet: new Eip1193Wallet(provider),
    network: NETWORKS.anvil,
    policy: { allowedChainIds: [31337], maxNativeTransferWei: ONE_ETH, requireApproval: true, swapSlippageBps: 50, swapMaxPriceDeviationBps: 200 },
    ...(opts.uniswap ? { uniswap: UNISWAP.anvil! } : {}),
    addressBook: new AddressBook([{ name: "Rahul", address: RAHUL }]),
    tokens: new TokenRegistry([
      { symbol: "TUSD", name: "Test USD", address: TUSD, decimals: 6, maxTransfer: "1000" },
      { symbol: "DAI", name: "Dai", address: DAI, decimals: 18, maxTransfer: "1" },
    ]),
    ...(opts.userRequest !== undefined ? { currentUserRequest: () => opts.userRequest! } : {}),
    audit: (e) => audit.push(e),
    newId: () => `id-${++id}`,
    sleep: async () => undefined,
    now: () => clock.now,
  });
  return { controller, clock, audit, provider };
}

const form = (recipient: string, asset: string, amount: string): UserTransferForm => ({ recipient, asset, amount });

async function proposed(controller: AccessController, f: UserTransferForm): Promise<TransferReview> {
  const out = await controller.proposeTransferFromUser(f);
  if (out.status !== "awaiting_user_approval") throw new Error(`expected awaiting approval, got ${JSON.stringify(out)}`);
  return out.review;
}

/** What a check outcome says, minus the provenance rows (the agent path under the passthrough layer records none). */
function summary(out: CheckOutcome): unknown {
  if (out.status === "needs_clarification") return { status: out.status, missing: out.missing };
  if (out.status === "invalid") return { status: out.status, code: out.error.code };
  return {
    status: out.status,
    checks: out.checks.filter((c) => c.id !== "recipient_source" && c.id !== "amount_source").map((c) => `${c.id}:${c.status}`),
    to: out.preview.to,
    valueWei: out.preview.valueWei,
    data: out.preview.data,
  };
}

describe("form to arguments", () => {
  it.each([
    [form("Rahul", "ETH", "0.1"), { action: "transfer_eth", recipient: "Rahul", amountEth: "0.1" }],
    [form(" Rahul ", "eth", " 0.1 "), { action: "transfer_eth", recipient: "Rahul", amountEth: "0.1" }],
    [form("Rahul", "", "0.1"), { action: "transfer_eth", recipient: "Rahul", amountEth: "0.1" }],
    [form("Rahul", "TUSD", "12.5"), { action: "transfer_erc20", recipient: "Rahul", token: "TUSD", amount: "12.5" }],
    [form("", "ETH", ""), { action: "transfer_eth" }],
  ])("%o", (f, args) => {
    expect(formToArgs(f)).toEqual(args);
  });

  it("treats the network's own currency symbol as ETH", () => {
    expect(formToArgs(form("Rahul", "SepoliaETH", "1"), "SepoliaETH")).toEqual({ action: "transfer_eth", recipient: "Rahul", amountEth: "1" });
  });

  it("ignores values that are not strings instead of passing them on", () => {
    const bad = { recipient: 42, asset: ["ETH"], amount: { x: 1 } } as unknown as UserTransferForm;
    expect(formToArgs(bad)).toEqual({ action: "transfer_eth" });
  });
});

describe("parity: the form gets exactly the checks a model's proposal gets", () => {
  // Under the passthrough layer the agent path trusts where values came from, so both paths reach the same
  // normaliser and the same checks; any difference here is a check the form skipped.
  const CASES: readonly [string, UserTransferForm, SetupOptions?][] = [
    ["a valid ETH transfer to a contact", form("Rahul", "ETH", "0.1")],
    ["a valid ETH transfer to a typed address", form(STRANGER, "ETH", "0.1")],
    ["over the per-transfer limit", form("Rahul", "ETH", "2")],
    ["more than the balance", form("Rahul", "ETH", "0.5"), { balanceWei: ONE_ETH / 10n }],
    ["the wallet on another network", form("Rahul", "ETH", "0.1"), { walletChainId: 11155111 }],
    ["a listed token", form("Rahul", "TUSD", "12.5")],
    ["a listed token over its cap", form("Rahul", "DAI", "2")],
    ["an unlisted token", form("Rahul", UNLISTED, "3")],
    ["a bad checksum", form("0x70997970c51812dc3a010c7d01b50e0d17dc79C8", "ETH", "0.1")],
    ["a malformed amount", form("Rahul", "ETH", "1.2.3")],
    ["a negative amount", form("Rahul", "ETH", "-1")],
    ["too many decimals", form("Rahul", "TUSD", "1.1234567")],
    ["a missing amount", form("Rahul", "ETH", "")],
    ["a missing recipient", form("", "ETH", "0.1")],
    ["a name not in the address book", form("Priya", "ETH", "0.1")],
  ];

  it.each(CASES)("%s", async (_name, f, opts) => {
    // The agent's user typed the same recipient in the chat, so both paths run the named-contact check.
    const agent = setup({ ...opts, userRequest: f.recipient });
    const user = setup(opts);
    const viaAgent = await agent.controller.checkTransfer(formToArgs(f));
    const viaForm = await user.controller.checkTransferFromUser(f);
    expect(summary(viaForm)).toEqual(summary(viaAgent));
  });

  it("differs on purpose for an amount with a comma: the model's path reads the user's words, the form stays strict", async () => {
    // In privacy mode the chat server puts the amount back exactly as the user wrote it ("1,5", "0,055"), so the
    // model's path reads it like the user's words (one reading used, several asked about with buttons). The form keeps
    // its own strict field format: Direct mode is unchanged.
    const viaAgent = await setup({ userRequest: "Rahul" }).controller.checkTransfer(formToArgs(form("Rahul", "ETH", "1,5")));
    const viaForm = await setup().controller.checkTransferFromUser(form("Rahul", "ETH", "1,5"));
    expect(viaForm.status).toBe("invalid");
    expect(viaAgent.status).not.toBe("invalid");
    const unclear = await setup({ userRequest: "Rahul" }).controller.checkTransfer(formToArgs(form("Rahul", "ETH", "0,055")));
    expect(unclear).toMatchObject({ status: "needs_clarification", reasons: [{ code: "AMOUNT_UNCLEAR", choices: [{ label: "0.055 ETH", reply: "By 0,055 I meant 0.055 ETH" }, { label: "55 ETH", reply: "By 0,055 I meant 55 ETH" }] }] });
  });

  it("a rejected form transfer is stored as rejected and cannot be approved", async () => {
    const { controller } = setup();
    const out = await controller.proposeTransferFromUser(form("Rahul", "ETH", "2"));
    expect(out.status).toBe("rejected_by_checks");
    if (out.status !== "rejected_by_checks") return;
    expect(out.review.checks.find((c) => c.id === "policy_spending_limit")?.status).toBe("fail");
    await expect(controller.approve(out.review.proposalId, out.review.digest)).rejects.toMatchObject({ code: "INVALID_STATE" });
  });
});

describe("where the values came from", () => {
  it("marks both values as entered in the form, needs no ticks, and records the form instead of a layer version", async () => {
    const { controller, audit } = setup({ currentLayer: true });
    const review = await proposed(controller, form("Rahul", "ETH", "0.1"));
    expect(review.intentLayerVersion).toBe(DIRECT_FORM_VERSION);
    expect(review.provenance).toEqual([
      { field: "recipient", sources: [{ kind: "form" }], decision: "ok", label: "Rahul, picked in the Direct form" },
      { field: "amount", sources: [{ kind: "form" }], decision: "ok", label: "Typed in the Direct form" },
    ]);
    expect(review.requiredConfirmations).toEqual([]);
    expect(review.checks.filter((c) => c.id === "recipient_source" || c.id === "amount_source").map((c) => c.status)).toEqual(["pass", "pass"]);
    expect(audit.some((e) => e.type === "intent.proposed")).toBe(true);
  });

  it("a typed address is labelled as typed", async () => {
    const { controller } = setup({ currentLayer: true });
    const review = await proposed(controller, form(STRANGER, "ETH", "0.1"));
    expect(review.provenance[0]?.label).toBe("Typed in the Direct form");
  });

  it("the agent path is unchanged: the same values with no chat message behind them are not proposed", async () => {
    const { controller } = setup({ currentLayer: true });
    const out = await controller.agentPort().proposeTransfer({ recipient: STRANGER, amountEth: "0.1" });
    expect(out.status).not.toBe("awaiting_user_approval");
    expect(controller.listReviews().some((r) => r.state === "awaiting_user_approval")).toBe(false);
  });

  it("checks the named contact against the form, not against an unrelated chat message", async () => {
    // The last chat message named Rahul, but the user then paid someone else from the form.
    const { controller } = setup({ userRequest: "send 0.1 ETH to Rahul" });
    const viaForm = await controller.checkTransferFromUser(form(STRANGER, "ETH", "0.1"));
    expect(viaForm.status).toBe("passed");
    // The same values from the model, against that chat message, still fail the contact check.
    const viaAgent = await controller.checkTransfer({ recipient: STRANGER, amountEth: "0.1" });
    expect(viaAgent.status).toBe("failed");
  });
});

describe("the agent cannot reach the form", () => {
  it("the agent port has exactly the agent's calls and no form methods", () => {
    const { controller } = setup();
    const port = controller.agentPort() as unknown as Record<string, unknown>;
    expect(Object.keys(port).sort()).toEqual(
      [
        "checkAddress",
        "checkSwap",
        "checkTransfer",
        "convertUsdToEth",
        "getBalances",
        "getNetworkFees",
        "getNodeHistory",
        "getRecentActivity",
        "getTokenAllowances",
        "getTransactionStatus",
        "getWalletInfo",
        "noteOwnHistory",
        "proposeGroup",
        "proposeRevoke",
        "proposeBatchPayment",
        "proposeSwap",
        "proposeTransfer",
        "resolveEnsName",
      ].sort(),
    );
    expect(port.proposeTransferFromUser).toBeUndefined();
    expect(port.checkTransferFromUser).toBeUndefined();
    expect(port.proposeSwapFromUser).toBeUndefined();
    expect(port.checkSwapFromUser).toBeUndefined();
    expect(Object.isFrozen(port)).toBe(true);
  });
});

describe("the form follows the same safeguards", () => {
  async function pause(controller: AccessController): Promise<void> {
    for (let i = 0; i < 3; i++) expect((await controller.proposeTransfer({ recipient: "Rahul", amountEth: "2" })).status).toBe("rejected_by_checks");
  }

  it("is paused like the agent after repeated rejections, until the user resumes", async () => {
    const { controller } = setup();
    await pause(controller);
    const out: ProposeOutcome = await controller.proposeTransferFromUser(form("Rahul", "ETH", "0.1"));
    expect(out).toMatchObject({ status: "invalid", error: { code: "PROPOSALS_PAUSED" } });
    controller.resumeProposals();
    expect((await controller.proposeTransferFromUser(form("Rahul", "ETH", "0.1"))).status).toBe("awaiting_user_approval");
  });

  it("can still dry-run while paused (a check stores nothing)", async () => {
    const { controller } = setup();
    await pause(controller);
    expect((await controller.checkTransferFromUser(form("Rahul", "ETH", "0.1"))).status).toBe("passed");
  });

  it("counts the form's own rejected proposals towards the pause", async () => {
    const { controller } = setup();
    for (let i = 0; i < 3; i++) await controller.proposeTransferFromUser(form("Rahul", "ETH", "2"));
    expect(controller.proposalPause().paused).toBe(true);
  });

  it("marks a first payment to an unknown address, not to a contact, and approves it at once", async () => {
    const { controller } = setup();
    const stranger = await proposed(controller, form(STRANGER, "ETH", "0.1"));
    expect(stranger.firstTimeRecipient).toBe(true);
    expect((await controller.approve(stranger.proposalId, stranger.digest)).state).toBe("approved");
    const contact = await proposed(controller, form("Rahul", "ETH", "0.1"));
    expect(contact.firstTimeRecipient).toBe(false);
  });

  it("runs the whole lifecycle with no model: form, approval, wallet, confirmed receipt", async () => {
    const { controller } = setup();
    const review = await proposed(controller, form("Rahul", "TUSD", "12.5"));
    expect(review.canProceed).toBe(true);
    await controller.approve(review.proposalId, review.digest);
    await controller.execute(review.proposalId);
    expect((await controller.trackReceipt(review.proposalId)).state).toBe("confirmed");
  });

  it("an approval must match the digest shown, as for any proposal", async () => {
    const { controller } = setup();
    const review = await proposed(controller, form("Rahul", "ETH", "0.1"));
    await expect(controller.approve(review.proposalId, `0x${"00".repeat(32)}`)).rejects.toBeTruthy();
    // A mismatched digest invalidates the proposal; the user makes a new one.
    expect(controller.getReview(review.proposalId).state).toBe("invalidated");
  });
});

describe("swaps from the form", () => {
  const swap = (pay: string, receive: string, amount: string, side: "pay" | "receive" = "pay"): UserSwapForm => ({ pay, receive, amount, side });

  it.each([
    [swap("ETH", "TUSD", "0.1"), { tokenIn: "ETH", tokenOut: "TUSD", amountIn: "0.1" }],
    [swap(" TUSD ", "ETH", " 5 ", "receive"), { tokenIn: "TUSD", tokenOut: "ETH", amountOut: "5" }],
    [swap("", "", ""), {}],
  ])("the form %o becomes the swap arguments %o", (f, args) => {
    expect(swapFormToArgs(f)).toEqual(args);
  });

  it("only the exact side 'receive' makes it exact output", () => {
    const odd = { pay: "ETH", receive: "TUSD", amount: "1", side: "RECEIVE" } as unknown as UserSwapForm;
    expect(swapFormToArgs(odd)).toEqual({ tokenIn: "ETH", tokenOut: "TUSD", amountIn: "1" });
  });

  // These fail before a quote is needed, so the mock wallet is enough; quoted swaps are compared
  // on Anvil with real Uniswap in tests/integration/anvil/direct.integration.test.ts.
  const CASES: readonly [string, UserSwapForm, SetupOptions][] = [
    ["no trusted Uniswap on this network", swap("ETH", "TUSD", "0.1"), {}],
    ["the same asset on both sides", swap("TUSD", "TUSD", "1"), { uniswap: true }],
    ["an unlisted token contract", swap("ETH", UNLISTED, "0.1"), { uniswap: true }],
    ["a symbol not on the list", swap("ETH", "XYZ", "0.1"), { uniswap: true }],
    ["a missing amount", swap("ETH", "TUSD", ""), { uniswap: true }],
    ["a malformed amount", swap("ETH", "TUSD", "1e3"), { uniswap: true }],
    ["the wallet on another network", swap("ETH", "TUSD", "0.1"), { uniswap: true, walletChainId: 11155111 }],
    ["no pool can quote it", swap("ETH", "TUSD", "0.1"), { uniswap: true }],
  ];

  it.each(CASES)("parity with the model's swap path: %s", async (_name, f, opts) => {
    const viaAgent = await setup(opts).controller.checkSwap(swapFormToArgs(f));
    const viaForm = await setup(opts).controller.checkSwapFromUser(f);
    expect(summary(viaForm)).toEqual(summary(viaAgent));
    expect(viaForm.status).not.toBe("passed");
  });

  it("reads the model's swap amount as a transfer's: a comma with two readings, or a missing value, is asked about", async () => {
    const { controller } = setup({ uniswap: true });
    const comma = await controller.checkSwap({ tokenIn: "TUSD", tokenOut: "ETH", amountIn: "0,055" });
    expect(comma).toMatchObject({ status: "needs_clarification", reasons: [{ field: "amount", code: "AMOUNT_UNCLEAR", choices: [{ label: "0.055 TUSD" }, { label: "55 TUSD" }] }] });
    const missing = await controller.checkSwap({ tokenIn: "ETH", tokenOut: "TUSD" });
    expect(missing).toMatchObject({ status: "needs_clarification", reasons: [{ field: "amount", code: "MISSING_VALUE" }] });
  });

  it("works out a fraction amount exactly for a swap or a transfer, and asks about one that is not exact", async () => {
    const { controller } = setup({ uniswap: true });
    for (const out of [
      await controller.checkSwap({ tokenIn: "TUSD", tokenOut: "ETH", amountIn: "1/3" }),
      await controller.checkTransfer({ recipient: "Rahul", amountEth: "1/3" }),
    ]) {
      expect(out).toMatchObject({ status: "needs_clarification", reasons: [{ field: "amount", code: "AMOUNT_UNCLEAR" }] });
    }
    // 1/1000 comes out exact: it is checked as 0.001, so the next step is the transfer's own (here, passed).
    expect(await controller.checkTransfer({ recipient: "Rahul", amountEth: "1/1000" })).toMatchObject({ status: "passed" });
  });

  it("is paused like the agent after repeated rejections, and stores nothing", async () => {
    const { controller } = setup({ uniswap: true });
    for (let i = 0; i < 3; i++) await controller.proposeTransfer({ recipient: "Rahul", amountEth: "2" });
    const before = controller.listReviews().length;
    expect(await controller.proposeSwapFromUser(swap("ETH", "TUSD", "0.1"))).toMatchObject({ status: "invalid", error: { code: "PROPOSALS_PAUSED" } });
    expect(controller.listReviews()).toHaveLength(before);
  });
});

