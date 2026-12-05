import { describe, expect, it } from "vitest";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import type { Address, Hex } from "../../../packages/core/wallet/types.js";
import { MockEip1193Provider } from "../../helpers/mock-eip1193.js";
import { fakePriceFeed } from "../../helpers/mock-price-feed.js";
import { ANVIL_PRICE_FEED } from "../../../packages/shared/config/price-feeds.js";
import { NETWORKS, type NetworkConfig } from "../../../packages/shared/config/networks.js";
import { createIntentLayerV12 } from "../../../packages/core/intent/index.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import {
  ConversationGuard,
  DEFAULT_AUTOMATION_POLICY,
  type AutomaticExecutor,
  type AutomaticPayment,
  type AutomaticPayOutcome,
  type AutomationPolicy,
  type GrantLiveState,
} from "../../../packages/core/validation/automation.js";
import type { Grant } from "../../../packages/core/permissions/grant.js";
import { AccessController } from "../../../packages/core/controller/access-controller.js";
import { MemoryProposalStore } from "../../../packages/core/controller/proposal-store.js";
import { OTHER_NETWORK, WALLET_CONTEXT_CHANGED } from "../../../packages/core/controller/messages.js";

const SENDER = "0x0000000000000000000000000000000000000a11" as Address;
const SESSION = "0x1111111111111111111111111111111111111111" as Address;
const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address;
const ONE_ETH = 10n ** 18n;
const NOW = 1_800_000_000_000;

const GRANT: Grant = {
  chainId: 31337,
  account: SENDER,
  sessionAccount: SESSION,
  delegationManager: "0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3" as Address,
  delegationHash: `0x${"ab".repeat(32)}` as Hex,
  context: "0x" as Hex,
  asset: { kind: "native" },
  periodAmount: ONE_ETH / 10n,
  periodSeconds: 86400,
  startTime: NOW / 1000 - 100,
  expiry: NOW / 1000 + 86400,
  periodTerms: "0x" as Hex,
  payees: [RAHUL],
  extraRestrictions: [],
};

/** Stands in for MetaMask's permission and the session key. Records every payment it is asked for. */
class FakeExecutor implements AutomaticExecutor {
  grant: Grant | null = GRANT;
  live: GrantLiveState = { revoked: false, paused: false, available: ONE_ETH / 10n, accountUpgraded: true, codeMismatches: [], sessionBalance: ONE_ETH };
  outcome: AutomaticPayOutcome = { status: "confirmed", hash: `0x${"cd".repeat(32)}` as Hex, blockNumber: 7n, gasUsed: 200_000n };
  readonly paid: AutomaticPayment[] = [];
  /** Runs while the permission is being looked up (the await a payment waits on), then is cleared. */
  duringLookup: (() => void) | null = null;
  async findGrant(): Promise<Grant | null> {
    const during = this.duringLookup;
    this.duringLookup = null;
    during?.();
    return this.grant;
  }
  async liveState(): Promise<GrantLiveState> {
    return this.live;
  }
  async estimatedFee(): Promise<bigint> {
    return 10n ** 15n;
  }
  async pay(_grant: Grant, payment: AutomaticPayment): Promise<AutomaticPayOutcome> {
    this.paid.push(payment);
    return this.outcome;
  }
  /** Every combined call, with the payments in it. `manyOutcome` stands in for the contracts' answer. */
  readonly paidTogether: AutomaticPayment[][] = [];
  manyOutcome: AutomaticPayOutcome | null = null;
  async payMany(items: readonly { grant: Grant; payment: AutomaticPayment }[]): Promise<AutomaticPayOutcome> {
    this.paidTogether.push(items.map((i) => i.payment));
    return this.manyOutcome ?? this.outcome;
  }
}

function setup(opts: { policy?: Partial<AutomationPolicy>; store?: MemoryProposalStore; book?: AddressBook; budgetWei?: bigint; network?: NetworkConfig } = {}) {
  const provider = new MockEip1193Provider({ account: SENDER, balances: { [SENDER]: 10n * ONE_ETH } });
  const intent = createIntentLayerV12();
  const executor = new FakeExecutor();
  const guard = new ConversationGuard();
  const policy: AutomationPolicy = { ...DEFAULT_AUTOMATION_POLICY, enabled: true, ...opts.policy };
  let id = 0;
  let turn = 0;
  const controller = new AccessController({
    intentLayer: intent,
    wallet: new Eip1193Wallet(provider),
    network: opts.network ?? NETWORKS.anvil,
    policy: {
      allowedChainIds: [(opts.network ?? NETWORKS.anvil).chainId],
      maxNativeTransferWei: ONE_ETH,
      requireApproval: true,
      ...(opts.budgetWei !== undefined ? { budgets: [{ asset: "ETH" as const, window: "day" as const, amount: opts.budgetWei }] } : {}),
    },
    addressBook: opts.book ?? new AddressBook([{ name: "Rahul", address: RAHUL }]),
    automation: { executor, policy: () => policy, guard },
    newId: () => `id-${++id}`,
    now: () => NOW,
    sleep: async () => undefined,
    ...(opts.store ? { store: opts.store } : {}),
  });
  /** The user types `text`, then the (untrusted) model proposes `args`. */
  const userAsks = (text: string, args: object) => {
    intent.observeUserMessage(`t${++turn}`, text);
    return controller.proposeTransfer(args);
  };
  return { provider, controller, executor, guard, policy, intent, userAsks };
}

describe("AccessController: automatic payments", () => {
  it("a typed amount to a contact inside the permission is authorised automatically, not approvable by click", async () => {
    const { controller, userAsks } = setup();
    const out = await userAsks("send 0.01 ETH to Rahul", { recipient: "Rahul", amountEth: "0.01" });
    expect(out.status).toBe("auto_authorised");
    if (out.status !== "auto_authorised") return;
    expect(out.review.state).toBe("auto_authorised");
    expect(out.review.execution).toMatchObject({ mode: "automatic", reasons: [] });
    expect(out.review.canProceed).toBe(false);
    expect(out.message).toContain("Do not say it is paid");
    // The agent's port can only propose: no way to pay, approve or change automation.
    const port = controller.agentPort() as unknown as Record<string, unknown>;
    expect(Object.keys(port).some((k) => /execute|approve|automatic|grant|permission/i.test(k))).toBe(false);
  });

  it("the trusted page pays it with exactly the proposed recipient and amount", async () => {
    const { controller, executor, guard, userAsks } = setup();
    const out = await userAsks("send 0.01 ETH to Rahul", { recipient: "Rahul", amountEth: "0.01" });
    if (out.status !== "auto_authorised") throw new Error(out.status);
    const done = await controller.executeAutomatic(out.review.proposalId);
    expect(done.state).toBe("confirmed");
    expect(done.txHash).toBe(`0x${"cd".repeat(32)}`);
    expect(executor.paid).toEqual([{ asset: { kind: "native" }, to: RAHUL, amount: ONE_ETH / 100n }]);
    expect(guard.paymentsInLastHour(NOW)).toBe(1);
    await expect(controller.executeAutomatic(out.review.proposalId)).rejects.toThrow(/not set to pay automatically/);
    expect(executor.paid).toHaveLength(1);
  });

  it("with automatic payments off, nothing changes: a normal card", async () => {
    const { userAsks } = setup({ policy: { enabled: false } });
    const out = await userAsks("send 0.01 ETH to Rahul", { recipient: "Rahul", amountEth: "0.01" });
    expect(out.status).toBe("awaiting_user_approval");
    if (out.status === "awaiting_user_approval") expect(out.review.execution).toBeUndefined();
  });

  it("an amount the user never typed is refused, and counts towards pausing automation", async () => {
    const { guard, userAsks } = setup();
    const out = await userAsks("send some ETH to Rahul", { recipient: "Rahul", amountEth: "0.05" });
    expect(out.status).toBe("needs_clarification");
    expect(guard.refusals).toBe(1);
  });

  it.each([
    ["the chat read outside content", (s: ReturnType<typeof setup>) => s.guard.taint("a web page"), "outside content"],
    ["no permission covers it", (s: ReturnType<typeof setup>) => (s.executor.grant = null), "No permission"],
    ["the limit is used up", (s: ReturnType<typeof setup>) => (s.executor.live = { ...s.executor.live, available: 0n }), "Over this period's limit"],
    ["the permission was revoked", (s: ReturnType<typeof setup>) => (s.executor.live = { ...s.executor.live, revoked: true }), "revoked"],
    ["the session key has no gas money", (s: ReturnType<typeof setup>) => (s.executor.live = { ...s.executor.live, sessionBalance: 0n }), "too little ETH for the network fee"],
  ])("falls back to a normal card when %s", async (_name, arrange, reason) => {
    const s = setup();
    arrange(s);
    const out = await s.userAsks("send 0.01 ETH to Rahul", { recipient: "Rahul", amountEth: "0.01" });
    expect(out.status).toBe("awaiting_user_approval");
    if (out.status !== "awaiting_user_approval") return;
    expect(out.review.canProceed).toBe(true);
    expect(out.review.execution?.mode).toBe("manual");
    expect(out.review.execution?.reasons.join(" ")).toContain(reason);
    expect(out.message).toContain("Not paid automatically");
  });

  it("a typed address that is not a contact is never paid automatically", async () => {
    const s = setup();
    const stranger = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
    const out = await s.userAsks(`send 0.01 ETH to ${stranger}`, { recipient: stranger, amountEth: "0.01" });
    expect(out.status).toBe("awaiting_user_approval");
    if (out.status === "awaiting_user_approval") expect(out.review.execution?.reasons.join(" ")).toContain("not one of your contacts");
    expect(s.executor.paid).toHaveLength(0);
  });

  it("the user names a contact and the model passes the contact's address: still automatic", async () => {
    const s = setup();
    const out = await s.userAsks("send 0.01 ETH to Rahul", { recipient: RAHUL, amountEth: "0.01" });
    expect(out.status).toBe("auto_authorised");
  });

  it("re-checks at payment time: a permission revoked after the decision is not used", async () => {
    const s = setup();
    const out = await s.userAsks("send 0.01 ETH to Rahul", { recipient: "Rahul", amountEth: "0.01" });
    if (out.status !== "auto_authorised") throw new Error(out.status);
    s.executor.live = { ...s.executor.live, revoked: true };
    const after = await s.controller.executeAutomatic(out.review.proposalId);
    expect(after.state).toBe("awaiting_user_approval");
    expect(after.canProceed).toBe(true);
    expect(after.execution?.reasons.join(" ")).toContain("revoked");
    expect(s.executor.paid).toHaveLength(0);
  });

  it("when the permission's contracts refuse the payment, the user gets a normal card", async () => {
    const s = setup();
    s.executor.outcome = { status: "refused", reason: "NativeTokenPeriodTransferEnforcer:transfer-amount-exceeded" };
    const out = await s.userAsks("send 0.01 ETH to Rahul", { recipient: "Rahul", amountEth: "0.01" });
    if (out.status !== "auto_authorised") throw new Error(out.status);
    const after = await s.controller.executeAutomatic(out.review.proposalId);
    expect(after.state).toBe("awaiting_user_approval");
    expect(after.execution?.reasons[0]).toContain("transfer-amount-exceeded");
    expect(s.guard.paymentsInLastHour(NOW)).toBe(0);
  });

  it("two automatic payments cannot together use more than what is left", async () => {
    const s = setup();
    s.executor.live = { ...s.executor.live, available: ONE_ETH / 100n + ONE_ETH / 200n }; // 0.015 left
    const first = await s.userAsks("send 0.01 ETH to Rahul", { recipient: "Rahul", amountEth: "0.01" });
    const second = await s.userAsks("send 0.008 ETH to Rahul", { recipient: "Rahul", amountEth: "0.008" });
    expect(first.status).toBe("auto_authorised");
    expect(second.status).toBe("awaiting_user_approval");
    if (second.status === "awaiting_user_approval") expect(second.review.execution?.reasons.join(" ")).toContain("Over this period's limit");
  });

  it("counts automatic payments against the spending budget, without the session key's fee (#108)", async () => {
    const s = setup({ budgetWei: (15n * ONE_ETH) / 1000n });
    const first = await s.userAsks("send 0.01 ETH to Rahul", { recipient: "Rahul", amountEth: "0.01" });
    if (first.status !== "auto_authorised") throw new Error(first.status);
    expect((await s.controller.executeAutomatic(first.review.proposalId)).state).toBe("confirmed");
    expect(s.controller.budgetUsage()[0]?.used).toBe("0.01");

    const second = await s.userAsks("send 0.008 ETH to Rahul", { recipient: "Rahul", amountEth: "0.008" });
    expect(second.status).toBe("rejected_by_checks");
    expect(s.executor.paid).toHaveLength(1);
  });

  it("a payment of exactly the budget is paid automatically: the session key's fee does not count when it is decided", async () => {
    const s = setup({ budgetWei: ONE_ETH / 100n });
    const out = await s.userAsks("send 0.01 ETH to Rahul", { recipient: "Rahul", amountEth: "0.01" });
    if (out.status !== "auto_authorised") throw new Error(out.status);
    expect(out.review.checks.find((c) => c.id === "policy_budget")?.status).toBe("pass");
    expect((await s.controller.executeAutomatic(out.review.proposalId)).state).toBe("confirmed");
    expect(s.controller.budgetUsage()[0]?.used).toBe("0.01");
  });

  it("a payment of exactly the budget that the user approves still counts its fee, and says the fee takes it over", async () => {
    const s = setup({ budgetWei: ONE_ETH / 100n, policy: { enabled: false } });
    const out = await s.userAsks("send 0.01 ETH to Rahul", { recipient: "Rahul", amountEth: "0.01" });
    if (out.status !== "rejected_by_checks") throw new Error(out.status);
    const message = out.review.checks.find((c) => c.id === "policy_budget")?.message ?? "";
    expect(message).toMatch(/this needs 0\.01 ETH plus about [\d.]+ ETH for the network fee/);
    expect(message).toMatch(/The network fee is what takes it over/);
  });

  it("an automatic payment that no longer fits the budget when it is paid is not paid (#108)", async () => {
    const s = setup({ budgetWei: (15n * ONE_ETH) / 1000n });
    const a = await s.userAsks("send 0.01 ETH to Rahul", { recipient: "Rahul", amountEth: "0.01" });
    const b = await s.userAsks("send 0.008 ETH to Rahul", { recipient: "Rahul", amountEth: "0.008" });
    if (a.status !== "auto_authorised" || b.status !== "auto_authorised") throw new Error(`${a.status} ${b.status}`);
    expect((await s.controller.executeAutomatic(a.review.proposalId)).state).toBe("confirmed");
    const after = await s.controller.executeAutomatic(b.review.proposalId);
    expect(after.state).toBe("invalidated");
    expect(after.error?.details?.join(" ")).toMatch(/over your daily budget/);
    expect(s.executor.paid).toHaveLength(1);
  });

  it("the user can cancel an automatic payment before it is sent", async () => {
    const s = setup();
    const out = await s.userAsks("send 0.01 ETH to Rahul", { recipient: "Rahul", amountEth: "0.01" });
    if (out.status !== "auto_authorised") throw new Error(out.status);
    expect(s.controller.cancel(out.review.proposalId).state).toBe("cancelled");
    await expect(s.controller.executeAutomatic(out.review.proposalId)).rejects.toThrow();
    expect(s.executor.paid).toHaveLength(0);
  });

  it("a blocked chat turn withdraws an automatic payment like any other proposal", async () => {
    const s = setup();
    const out = await s.userAsks("send 0.01 ETH to Rahul", { recipient: "Rahul", amountEth: "0.01" });
    if (out.status !== "auto_authorised") throw new Error(out.status);
    expect(s.controller.withdrawFromBlockedTurn(out.review.proposalId).state).toBe("cancelled");
    expect(s.executor.paid).toHaveLength(0);
  });

  it("a wallet account change invalidates automatic payments that were not sent yet", async () => {
    const s = setup();
    const out = await s.userAsks("send 0.01 ETH to Rahul", { recipient: "Rahul", amountEth: "0.01" });
    if (out.status !== "auto_authorised") throw new Error(out.status);
    s.provider.emit("accountsChanged", ["0x0000000000000000000000000000000000000b22"]);
    expect(s.controller.getReview(out.review.proposalId).state).toBe("invalidated");
  });

  it("after a reload, an unsent automatic payment becomes a normal card and one being paid is stopped", async () => {
    const store = new MemoryProposalStore();
    const s = setup({ store });
    const out = await s.userAsks("send 0.01 ETH to Rahul", { recipient: "Rahul", amountEth: "0.01" });
    if (out.status !== "auto_authorised") throw new Error(out.status);
    const other = await s.userAsks("send 0.02 ETH to Rahul", { recipient: "Rahul", amountEth: "0.02" });
    if (other.status !== "auto_authorised") throw new Error(other.status);
    const rec = store.get(other.review.proposalId)!;
    rec.state = "session_signing";
    store.set(rec);
    const reloaded = setup({ store });
    expect(reloaded.controller.recoverInterrupted()).toEqual([other.review.proposalId]);
    expect(reloaded.controller.getReview(out.review.proposalId)).toMatchObject({ state: "awaiting_user_approval", execution: { mode: "manual" } });
    expect(reloaded.controller.getReview(other.review.proposalId).state).toBe("invalidated");
  });

  it("after the page switched networks, an unsent automatic payment from the old network expires instead of becoming a card", async () => {
    const store = new MemoryProposalStore();
    const s = setup({ store });
    const out = await s.userAsks("send 0.01 ETH to Rahul", { recipient: "Rahul", amountEth: "0.01" });
    if (out.status !== "auto_authorised") throw new Error(out.status);
    const onMainnet = setup({ store, network: NETWORKS.ethereum! });
    onMainnet.controller.recoverInterrupted();
    expect(onMainnet.controller.getReview(out.review.proposalId)).toMatchObject({ state: "expired", error: { code: "PROPOSAL_EXPIRED", message: OTHER_NETWORK } });
    await expect(onMainnet.controller.approve(out.review.proposalId, out.review.digest)).rejects.toThrow();
  });

  it("MetaMask's own smart-account delegation is recognised; any other delegation still warns", async () => {
    const s = setup();
    s.provider.code.set(SENDER.toLowerCase(), "0xef0100" + "63c0c19a282a1B52b07dD5a65b58948A07DAE32B".toLowerCase());
    const mm = await s.controller.getWalletInfo();
    expect(mm).toMatchObject({ accountType: "eip7702_delegated", metamaskSmartAccount: true, warnings: [] });
    s.provider.code.set(SENDER.toLowerCase(), "0xef0100" + "00000000000000000000000000000000000dead1");
    const other = await s.controller.getWalletInfo();
    expect(other.metamaskSmartAccount).toBeUndefined();
    expect(other.warnings.join(" ")).toContain("treat the account as compromised");
  });

  it("a swap is never automatic", async () => {
    const s = setup();
    const out = await s.controller.proposeSwap({ tokenIn: "ETH", tokenOut: "TUSD", amountIn: "0.01" });
    expect(out.status).not.toBe("auto_authorised");
    expect(s.executor.paid).toHaveLength(0);
  });
});

/**
 * Contacts the user adds in the page's Contacts panel replace the entries of the same AddressBook
 * the controller holds (apps/web/src/features/contacts/lib/contacts-sync.ts), so they count at once.
 */
describe("AccessController: payments from a document are never automatic", () => {
  // Worst case for the document flow: the invoice pays Rahul, a contact the permission names, an amount
  // inside the permission. The value still came from the document, so a person must approve it.
  it("a Pay button click (the document's values, sent as pasted) to a permitted contact is a normal card", async () => {
    const { controller, executor, intent } = setup();
    intent.observeUserMessage("t1", "pay this invoice");
    intent.setDocuments!([{ documentId: "d".repeat(32), pages: [{ page: 1, text: `Pay 0.01 ETH to ${RAHUL}` }] }]);
    const click = `Pay 0.01 ETH to ${RAHUL}`;
    intent.observeUserMessage("t2", click, [{ text: click, origin: "pasted" }]);
    const out = await controller.proposeTransfer({ recipient: RAHUL, amountEth: "0.01" });
    expect(out.status).toBe("awaiting_user_approval");
    expect(executor.paid).toEqual([]);
  });
});

describe("AccessController: contacts added or removed while the app runs", () => {
  const ASHA = "0x90F79bf6EB2c4f870365E785982E1f101E93b906" as Address;
  const withAsha = [{ name: "Rahul", address: RAHUL }, { name: "Asha", address: ASHA }];

  it("a name is unknown until the user adds the contact, then resolves", async () => {
    const book = new AddressBook([{ name: "Rahul", address: RAHUL }]);
    const s = setup({ book, policy: { enabled: false } });
    const before = await s.userAsks("send 0.01 ETH to Asha", { recipient: "Asha", amountEth: "0.01" });
    expect(before.status).toBe("needs_clarification");
    book.replace(withAsha);
    const after = await s.userAsks("send 0.01 ETH to Asha", { recipient: "Asha", amountEth: "0.01" });
    expect(after.status).toBe("awaiting_user_approval");
    if (after.status === "awaiting_user_approval") expect(after.review.recipient).toBe(ASHA);
  });

  it("a new contact that the permission names is paid automatically", async () => {
    const book = new AddressBook([{ name: "Rahul", address: RAHUL }]);
    const s = setup({ book });
    s.executor.grant = { ...GRANT, payees: [RAHUL, ASHA] };
    book.replace(withAsha);
    const out = await s.userAsks("send 0.01 ETH to Asha", { recipient: "Asha", amountEth: "0.01" });
    if (out.status !== "auto_authorised") throw new Error(out.status);
    const done = await s.controller.executeAutomatic(out.review.proposalId);
    expect(done.state).toBe("confirmed");
    expect(s.executor.paid).toEqual([{ asset: { kind: "native" }, to: ASHA, amount: ONE_ETH / 100n }]);
  });

  it("a new contact that the permission does not name falls back to a card with the reason", async () => {
    const book = new AddressBook([{ name: "Rahul", address: RAHUL }]);
    const s = setup({ book }); // the permission names Rahul only
    book.replace(withAsha);
    const out = await s.userAsks("send 0.01 ETH to Asha", { recipient: "Asha", amountEth: "0.01" });
    expect(out.status).toBe("awaiting_user_approval");
    if (out.status !== "awaiting_user_approval") return;
    const failed = out.review.execution?.checks.filter((c) => c.status === "fail").map((c) => c.id);
    expect(failed).toEqual(["grant_covers"]);
    expect(out.review.execution?.reasons.length).toBeGreaterThan(0);
    expect(s.executor.paid).toHaveLength(0);
  });

  it("a contact removed after the decision is not paid automatically: re-checked at payment time", async () => {
    const book = new AddressBook(withAsha);
    const s = setup({ book });
    s.executor.grant = { ...GRANT, payees: [RAHUL, ASHA] };
    const out = await s.userAsks("send 0.01 ETH to Asha", { recipient: "Asha", amountEth: "0.01" });
    if (out.status !== "auto_authorised") throw new Error(out.status);
    book.replace([{ name: "Rahul", address: RAHUL }]);
    const after = await s.controller.executeAutomatic(out.review.proposalId);
    expect(after.state).toBe("awaiting_user_approval");
    expect(after.execution?.reasons.join(" ")).toContain("not one of your contacts");
    expect(s.executor.paid).toHaveLength(0);
  });

  it("the agent's port has no way to add, rename or remove contacts", () => {
    const { controller } = setup();
    const port = controller.agentPort() as unknown as Record<string, unknown>;
    expect(Object.keys(port).sort()).toEqual([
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
      "proposeBatchPayment",
      "proposeGroup",
      "proposeRevoke",
      "proposeSwap",
      "proposeTransfer",
      "resolveEnsName",
    ]);
    expect(Object.keys(port).some((k) => /contact|address_?book|replace|rename|remove/i.test(k))).toBe(false);
    expect(Object.isFrozen(port)).toBe(true);
  });
});


describe("AccessController: several automatic payments in one transaction", () => {
  async function two(s: ReturnType<typeof setup>): Promise<string[]> {
    const a = await s.userAsks("send 0.01 ETH to Rahul", { recipient: "Rahul", amountEth: "0.01" });
    const b = await s.userAsks("send 0.02 ETH to Rahul", { recipient: "Rahul", amountEth: "0.02" });
    if (a.status !== "auto_authorised" || b.status !== "auto_authorised") throw new Error(`${a.status} ${b.status}`);
    return [a.review.proposalId, b.review.proposalId];
  }

  it("pays a turn's automatic payments with one session-key call, both confirmed with the same hash", async () => {
    const s = setup();
    const ids = await two(s);
    const results = await s.controller.executeAutomaticGroup(ids);
    expect(results.map((r) => r.state)).toEqual(["confirmed", "confirmed"]);
    expect(new Set(results.map((r) => r.txHash)).size).toBe(1);
    expect(s.executor.paidTogether).toHaveLength(1);
    expect(s.executor.paidTogether[0]!.map((p) => p.amount)).toEqual([ONE_ETH / 100n, ONE_ETH / 50n]);
    expect(s.executor.paid).toHaveLength(0);
    expect(s.guard.paymentsInLastHour(NOW)).toBe(2);
  });

  it("when the contracts refuse the combined call, nothing is paid: the payments wait for the user's answer", async () => {
    const s = setup();
    const ids = await two(s);
    s.executor.manyOutcome = { status: "refused", reason: "NativeTokenPeriodTransferEnforcer:transfer-amount-exceeded" };
    const results = await s.controller.executeAutomaticGroup(ids);
    expect(results.map((r) => r.state)).toEqual(["auto_authorised", "auto_authorised"]);
    expect(results.every((r) => r.execution?.heldForUser?.includes("refused paying these together"))).toBe(true);
    expect(s.executor.paid).toHaveLength(0); // never one at a time on its own
    // No automatic path pays a held payment by itself.
    await expect(s.controller.executeAutomatic(ids[0]!)).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect((await s.controller.executeAutomaticGroup(ids)).map((r) => r.state)).toEqual(["auto_authorised", "auto_authorised"]);
    expect(s.executor.paidTogether).toHaveLength(1);
    expect(s.executor.paid).toHaveLength(0);
    const port = s.controller.agentPort() as unknown as Record<string, unknown>;
    expect(port.payAutomaticOneByOne).toBeUndefined();
    expect(port.declineAutomaticOneByOne).toBeUndefined();
  });

  it("only the user's explicit yes pays them, each on its own and checked again", async () => {
    const s = setup();
    const ids = await two(s);
    s.executor.manyOutcome = { status: "refused", reason: "over the period limit" };
    await s.controller.executeAutomaticGroup(ids);
    const results = await s.controller.payAutomaticOneByOne(ids);
    expect(results.map((r) => r.state)).toEqual(["confirmed", "confirmed"]);
    expect(s.executor.paid).toHaveLength(2);
    expect(results.every((r) => r.execution?.heldForUser === undefined)).toBe(true);
    // A second click pays nothing more.
    await s.controller.payAutomaticOneByOne(ids);
    expect(s.executor.paid).toHaveLength(2);
  });

  it("the user's no turns them into normal cards, and nothing is paid", async () => {
    const s = setup();
    const ids = await two(s);
    s.executor.manyOutcome = { status: "refused", reason: "over the period limit" };
    await s.controller.executeAutomaticGroup(ids);
    const results = s.controller.declineAutomaticOneByOne(ids);
    expect(results.map((r) => r.state)).toEqual(["awaiting_user_approval", "awaiting_user_approval"]);
    expect(results[0]!.execution?.reasons[0]).toContain("You chose to approve these yourself");
    expect(s.executor.paid).toHaveLength(0);
    // The yes no longer applies to them.
    await s.controller.payAutomaticOneByOne(ids);
    expect(s.executor.paid).toHaveLength(0);
  });

  it("payAutomaticOneByOne pays nothing that was not held for the user", async () => {
    const s = setup();
    const ids = await two(s);
    const results = await s.controller.payAutomaticOneByOne(ids);
    expect(results.map((r) => r.state)).toEqual(["auto_authorised", "auto_authorised"]);
    expect(s.executor.paid).toHaveLength(0);
  });

  it("counts the hourly limit over the whole group: the rest becomes a card with the reason", async () => {
    const s = setup({ policy: { maxPerHour: 1 } });
    const ids = await two(s);
    const results = await s.controller.executeAutomaticGroup(ids);
    expect(results[0]!.state).toBe("confirmed");
    expect(results[1]!.state).toBe("awaiting_user_approval");
    expect(results[1]!.execution?.reasons.join(" ")).toContain("more than 1 automatic payments in an hour");
    expect(s.executor.paidTogether).toHaveLength(0);
    expect(s.executor.paid).toHaveLength(1);
  });

  it("an executor without payMany pays one at a time; a single payment never uses payMany", async () => {
    const s = setup();
    const ids = await two(s);
    (s.executor as { payMany?: unknown }).payMany = undefined;
    expect((await s.controller.executeAutomaticGroup(ids)).map((r) => r.state)).toEqual(["confirmed", "confirmed"]);
    expect(s.executor.paid).toHaveLength(2);
    const t = setup();
    const one = await t.userAsks("send 0.01 ETH to Rahul", { recipient: "Rahul", amountEth: "0.01" });
    if (one.status !== "auto_authorised") throw new Error(one.status);
    await t.controller.executeAutomaticGroup([one.review.proposalId]);
    expect(t.executor.paidTogether).toHaveLength(0);
    expect(t.executor.paid).toHaveLength(1);
  });

  it("a reverted combined payment marks every payment reverted", async () => {
    const s = setup();
    const ids = await two(s);
    s.executor.manyOutcome = { status: "reverted", hash: `0x${"ef".repeat(32)}` as Hex, blockNumber: 8n, gasUsed: 90_000n };
    expect((await s.controller.executeAutomaticGroup(ids)).map((r) => r.state)).toEqual(["reverted", "reverted"]);
  });

  it("skips what is not set to pay automatically, and is not on the agent port", async () => {
    const s = setup();
    const ids = await two(s);
    s.controller.cancel(ids[1]!);
    const results = await s.controller.executeAutomaticGroup(ids);
    expect(results.map((r) => r.state)).toEqual(["confirmed", "cancelled"]);
    expect((s.controller.agentPort() as unknown as Record<string, unknown>).executeAutomaticGroup).toBeUndefined();
  });
});

describe("AccessController: the Direct form (issue #22) and automatic payments", () => {
  it("a form transfer inside the permission is still a card the user approves", async () => {
    const { controller, executor } = setup();
    const out = await controller.proposeTransferFromUser({ recipient: "Rahul", asset: "ETH", amount: "0.01" });
    expect(out.status).toBe("awaiting_user_approval");
    if (out.status !== "awaiting_user_approval") return;
    expect(out.review.state).toBe("awaiting_user_approval");
    // No automatic decision at all, so the card shows no automatic-payment reasons either.
    expect(out.review.execution).toBeUndefined();
    expect(out.review.intentLayerVersion).toBe("direct-form");
    await expect(controller.executeAutomatic(out.review.proposalId)).rejects.toThrow(/not set to pay automatically/);
    expect(executor.paid).toHaveLength(0);
  });

  it("a form transfer that fails its checks does not count towards the chat's refusals; the agent's does", async () => {
    const { controller, guard, userAsks } = setup();
    const formOut = await controller.proposeTransferFromUser({ recipient: "Rahul", asset: "ETH", amount: "5" });
    expect(formOut.status).not.toBe("auto_authorised");
    expect(guard.refusals).toBe(0);
    await userAsks("send 5 ETH to Rahul", { recipient: "Rahul", amountEth: "5" });
    expect(guard.refusals).toBe(1);
  });
});

describe("AccessController: automatic payment of a dollar amount", () => {
  async function dollars(move: bigint) {
    const s = setup();
    const feed = fakePriceFeed({ answer: 3000_00000000n, updatedAt: NOW / 1000 - 60 });
    s.provider.contracts.set(ANVIL_PRICE_FEED.ethUsd.toLowerCase(), feed.contract);
    s.intent.observeUserMessage("t1", "pay $10 to Rahul");
    const out = await s.controller.proposeTransfer({ recipient: "Rahul", amountUsd: "10" });
    if (out.status !== "auto_authorised") throw new Error(out.status);
    feed.state.answer = 3000_00000000n + move;
    return { ...s, id: out.review.proposalId };
  }

  it("pays the converted ETH amount while the price holds", async () => {
    const { controller, executor, id } = await dollars(27_00000000n);
    expect((await controller.executeAutomatic(id)).state).toBe("confirmed");
    expect(executor.paid).toEqual([{ asset: { kind: "native" }, to: RAHUL, amount: 3333333333333334n }]);
  });

  it("follows the same rule as a manual send: a move over 1% pays nothing", async () => {
    const { controller, executor, id } = await dollars(-33_00000000n);
    await expect(controller.executeAutomatic(id)).rejects.toMatchObject({ code: "REVALIDATION_FAILED" });
    expect(executor.paid).toHaveLength(0);
  });
});

// Found by mutation testing (#106): each of these could be removed from automatic.ts without any
// other test failing.
describe("AccessController: what an automatic payment checks again when it is paid", () => {
  async function authorised(s: ReturnType<typeof setup>, amountEth = "0.01"): Promise<string> {
    const out = await s.userAsks(`send ${amountEth} ETH to Rahul`, { recipient: "Rahul", amountEth });
    if (out.status !== "auto_authorised") throw new Error(out.status);
    return out.review.proposalId;
  }

  it("another wallet account, without MetaMask saying so, stops the payment", async () => {
    const s = setup();
    const id = await authorised(s);
    s.provider.account = "0x0000000000000000000000000000000000000b22"; // no accountsChanged event
    await expect(s.controller.executeAutomatic(id)).rejects.toMatchObject({ code: "REVALIDATION_FAILED", details: expect.arrayContaining([WALLET_CONTEXT_CHANGED]) });
    expect(s.controller.getReview(id).state).toBe("invalidated");
    expect(s.executor.paid).toHaveLength(0);
  });

  it("another network, without MetaMask saying so, stops the payment", async () => {
    const s = setup();
    const id = await authorised(s);
    s.provider.chainId = 1; // no chainChanged event
    await expect(s.controller.executeAutomatic(id)).rejects.toMatchObject({ code: "REVALIDATION_FAILED", details: expect.arrayContaining([WALLET_CONTEXT_CHANGED]) });
    expect(s.controller.getReview(id).state).toBe("invalidated");
    expect(s.executor.paid).toHaveLength(0);
  });

  it("paying the same payment twice at once pays it once", async () => {
    const s = setup();
    const id = await authorised(s);
    const [first, second] = await Promise.allSettled([s.controller.executeAutomatic(id), s.controller.executeAutomatic(id)]);
    expect(first.status).toBe("fulfilled");
    expect(second).toMatchObject({ status: "rejected", reason: { code: "DUPLICATE_EXECUTION" } });
    expect(s.executor.paid).toHaveLength(1);
  });

  it("paying overlapping groups at once pays each payment once", async () => {
    const s = setup();
    const [a, b, c] = [await authorised(s), await authorised(s, "0.02"), await authorised(s, "0.03")];
    const [first, second] = await Promise.allSettled([s.controller.executeAutomaticGroup([a, b]), s.controller.executeAutomaticGroup([b, c])]);
    expect(first.status).toBe("fulfilled");
    expect(second).toMatchObject({ status: "rejected", reason: { code: "DUPLICATE_EXECUTION" } });
    expect(s.executor.paidTogether).toEqual([[expect.objectContaining({ amount: ONE_ETH / 100n }), expect.objectContaining({ amount: ONE_ETH / 50n })]]);
    expect(s.executor.paid).toHaveLength(0);
  });

  it("a double click on 'pay them one by one' pays each held payment once", async () => {
    const s = setup();
    const ids = [await authorised(s), await authorised(s, "0.02")];
    s.executor.manyOutcome = { status: "refused", reason: "over the period limit" };
    await s.controller.executeAutomaticGroup(ids); // refused together: held for the user's answer
    const [first, second] = await Promise.allSettled([s.controller.payAutomaticOneByOne(ids), s.controller.payAutomaticOneByOne([ids[1]!])]);
    expect(first.status).toBe("fulfilled");
    expect(second).toMatchObject({ status: "rejected", reason: { code: "DUPLICATE_EXECUTION" } });
    expect(s.executor.paid).toHaveLength(2);
  });

  it("a payment already sent stays confirmed when the wallet account changes later", async () => {
    const s = setup();
    const id = await authorised(s);
    expect((await s.controller.executeAutomatic(id)).state).toBe("confirmed");
    s.provider.emit("accountsChanged", ["0x0000000000000000000000000000000000000b22"]);
    expect(s.controller.getReview(id).state).toBe("confirmed");
  });

  it("a payment does not count against itself: one that fits in what is left is paid", async () => {
    const s = setup();
    s.executor.live = { ...s.executor.live, available: ONE_ETH / 100n + ONE_ETH / 200n }; // 0.015 left
    const id = await authorised(s);
    expect((await s.controller.executeAutomatic(id)).state).toBe("confirmed");
  });

  it("a cancelled automatic payment no longer counts against what is left", async () => {
    const s = setup();
    s.executor.live = { ...s.executor.live, available: ONE_ETH / 100n + ONE_ETH / 200n }; // 0.015 left
    s.controller.cancel(await authorised(s));
    const second = await s.userAsks("send 0.008 ETH to Rahul", { recipient: "Rahul", amountEth: "0.008" });
    expect(second.status).toBe("auto_authorised");
  });

  it("the hourly limit counts payments made earlier in the hour", async () => {
    const s = setup({ policy: { maxPerHour: 2 } });
    const ids = [await authorised(s), await authorised(s, "0.02")];
    s.guard.recordPayment(NOW); // one paid earlier this hour: room for one more
    const results = await s.controller.executeAutomaticGroup(ids);
    expect(results.map((r) => r.state)).toEqual(["confirmed", "awaiting_user_approval"]);
    expect(s.executor.paid).toHaveLength(1);
  });
});

describe("AccessController: what changes while an automatic payment waits on its lookups is never undone (#404)", () => {
  const OTHER_ACCOUNT = "0x0000000000000000000000000000000000000b22";

  it("a wallet switch during the permission lookup leaves the payment invalidated, and nothing is paid", async () => {
    const s = setup();
    const out = await s.userAsks("send 0.01 ETH to Rahul", { recipient: "Rahul", amountEth: "0.01" });
    if (out.status !== "auto_authorised") throw new Error(out.status);
    const id = out.review.proposalId;
    s.executor.duringLookup = () => s.provider.emit("accountsChanged", [OTHER_ACCOUNT]);
    await expect(s.controller.executeAutomatic(id)).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(s.controller.getReview(id).state).toBe("invalidated");
    expect(s.executor.paid).toHaveLength(0);
  });

  it("a wallet switch while the next payment in a group is checked: the one already checked is not paid either", async () => {
    const s = setup();
    const a = await s.userAsks("send 0.01 ETH to Rahul", { recipient: "Rahul", amountEth: "0.01" });
    const b = await s.userAsks("send 0.02 ETH to Rahul", { recipient: "Rahul", amountEth: "0.02" });
    if (a.status !== "auto_authorised" || b.status !== "auto_authorised") throw new Error(`${a.status} ${b.status}`);
    const ids = [a.review.proposalId, b.review.proposalId];
    // The first is checked and ready; the account changes while the second's permission is looked up.
    let lookups = 0;
    const findGrant = s.executor.findGrant.bind(s.executor);
    s.executor.findGrant = async () => {
      if (++lookups === 2) s.provider.emit("accountsChanged", [OTHER_ACCOUNT]);
      return findGrant();
    };
    const results = await s.controller.executeAutomaticGroup(ids);
    expect(lookups).toBe(2);
    expect(results.map((r) => r.state)).toEqual(["invalidated", "invalidated"]);
    expect(s.executor.paid).toHaveLength(0);
    expect(s.executor.paidTogether).toHaveLength(0);
  });

  async function auto(s: ReturnType<typeof setup>, amountEth: string): Promise<string> {
    const out = await s.userAsks(`send ${amountEth} ETH to Rahul`, { recipient: "Rahul", amountEth });
    if (out.status !== "auto_authorised") throw new Error(out.status);
    return out.review.proposalId;
  }

  /** Runs `during` once, on the n-th permission lookup from now (the lookups made while paying). */
  function onLookup(s: ReturnType<typeof setup>, n: number, during: () => void): () => number {
    let lookups = 0;
    const findGrant = s.executor.findGrant.bind(s.executor);
    s.executor.findGrant = async () => {
      if (++lookups === n) during();
      return findGrant();
    };
    return () => lookups;
  }

  it("a wallet switch during the chain reads (before the permission lookup) also wins", async () => {
    const s = setup();
    const id = await auto(s, "0.01");
    const request = s.provider.request.bind(s.provider);
    let switched = false;
    s.provider.request = async (args) => {
      const out = await request(args);
      if (!switched && args.method === "eth_getBalance") {
        switched = true;
        s.provider.emit("accountsChanged", [OTHER_ACCOUNT]);
      }
      return out;
    };
    await expect(s.controller.executeAutomatic(id)).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(switched).toBe(true);
    expect(s.controller.getReview(id).state).toBe("invalidated");
    expect(s.executor.paid).toHaveLength(0);
  });

  it("a network switch during the permission lookup leaves the payment invalidated, and nothing is paid", async () => {
    const s = setup();
    const id = await auto(s, "0.01");
    s.executor.duringLookup = () => s.provider.emit("chainChanged", "0x1");
    await expect(s.controller.executeAutomatic(id)).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(s.controller.getReview(id).state).not.toBe("confirmed");
    expect(s.executor.paid).toHaveLength(0);
  });

  it("without payMany, one at a time: a wallet switch while the second is checked stops the first too", async () => {
    const s = setup();
    const ids = [await auto(s, "0.01"), await auto(s, "0.02")];
    (s.executor as { payMany?: unknown }).payMany = undefined;
    const lookups = onLookup(s, 2, () => s.provider.emit("accountsChanged", [OTHER_ACCOUNT]));
    const results = await s.controller.executeAutomaticGroup(ids);
    expect(lookups()).toBe(2);
    expect(results.map((r) => r.state)).toEqual(["invalidated", "invalidated"]);
    expect(s.executor.paid).toHaveLength(0);
  });

  it("in a group, only the payment that changed is left out: the others are still paid together", async () => {
    const store = new MemoryProposalStore();
    const s = setup({ store });
    const ids = [await auto(s, "0.01"), await auto(s, "0.02"), await auto(s, "0.03")];
    // Stands in for any change made outside the payment while the third is checked (the store is what the ledger reads).
    onLookup(s, 3, () => store.set({ ...store.get(ids[0]!)!, state: "cancelled" }));
    const results = await s.controller.executeAutomaticGroup(ids);
    expect(results.map((r) => r.state)).toEqual(["cancelled", "confirmed", "confirmed"]);
    expect(s.executor.paidTogether.map((call) => call.map((p) => p.amount))).toEqual([[ONE_ETH / 50n, (ONE_ETH * 3n) / 100n]]);
    expect(s.executor.paid).toHaveLength(0);
  });

  it("in a group of two, when one changed the other is paid on its own", async () => {
    const store = new MemoryProposalStore();
    const s = setup({ store });
    const ids = [await auto(s, "0.01"), await auto(s, "0.02")];
    onLookup(s, 2, () => store.set({ ...store.get(ids[0]!)!, state: "cancelled" }));
    const results = await s.controller.executeAutomaticGroup(ids);
    expect(results.map((r) => r.state)).toEqual(["cancelled", "confirmed"]);
    expect(s.executor.paidTogether).toHaveLength(0);
    expect(s.executor.paid.map((p) => p.amount)).toEqual([ONE_ETH / 50n]);
  });

  it("the user's yes to pay held payments one by one: a wallet switch during the first stops both", async () => {
    const s = setup();
    const ids = [await auto(s, "0.01"), await auto(s, "0.02")];
    s.executor.manyOutcome = { status: "refused", reason: "over the period limit" };
    await s.controller.executeAutomaticGroup(ids);
    onLookup(s, 1, () => s.provider.emit("accountsChanged", [OTHER_ACCOUNT]));
    const results = await s.controller.payAutomaticOneByOne(ids);
    expect(results.map((r) => r.state)).toEqual(["invalidated", "invalidated"]);
    expect(s.executor.paid).toHaveLength(0);
  });
});
