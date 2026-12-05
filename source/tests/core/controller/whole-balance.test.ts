import { describe, expect, it } from "vitest";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { MockEip1193Provider } from "../../helpers/mock-eip1193.js";
import { mockErc20 } from "../../helpers/mock-erc20.js";
import { NETWORKS } from "../../../packages/shared/config/networks.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import { TokenRegistry } from "../../../packages/core/permissions/token-registry.js";
import { AccessController } from "../../../packages/core/controller/access-controller.js";
import { FEE_HEADROOM } from "../../../packages/core/controller/proposal-checks/chain-reads.js";
import { createIntentLayerV13, type JudgeAnswer, type JudgeRequest } from "../../../packages/core/intent/index.js";
import { automationChecks, ConversationGuard } from "../../../packages/core/validation/automation.js";

const SENDER = "0x0000000000000000000000000000000000000a11";
const OTHER = "0x0000000000000000000000000000000000000b22";
const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const TUSD = "0x00000000000000000000000000000000000071d5";
const YES: JudgeAnswer = { asked_in_message: 1, request_type: "request", still_wanted: true, values_match: true, verdict: "yes" };
const ETH = 10n ** 18n;
const GAS = 21_000n;
const PRICE = 1_000_000_000n;

/**
 * The page's wiring: `wallet` is MetaMask (account, signing); `checkedReads` is the two-node check every payment read
 * goes through. They report different balances here, so a test can tell which one an amount came from.
 */
function setup(options: { checkedBalance?: bigint; walletBalance?: bigint; tokenBalance?: bigint; judge?: () => Promise<JudgeAnswer> } = {}) {
  const wallet = new MockEip1193Provider({ account: SENDER, balances: { [SENDER]: options.walletBalance ?? 9n * ETH }, gasPrice: PRICE, gasEstimate: GAS });
  const checked = new MockEip1193Provider({ account: SENDER, balances: { [SENDER]: options.checkedBalance ?? ETH / 2n }, gasPrice: PRICE, gasEstimate: GAS });
  const erc20 = mockErc20({ name: "Test USD", symbol: "TUSD", decimals: 6, balances: { [SENDER]: options.tokenBalance ?? 250_000_000n } });
  for (const p of [wallet, checked]) p.contracts.set(TUSD.toLowerCase(), erc20);
  const intent = createIntentLayerV13();
  const judged: JudgeRequest[] = [];
  let id = 0;
  const controller = new AccessController({
    intentLayer: intent,
    judge: async (request: JudgeRequest) => {
      judged.push(request);
      return options.judge ? options.judge() : YES;
    },
    wallet: new Eip1193Wallet(wallet),
    checkedReads: new Eip1193Wallet(checked),
    network: NETWORKS.anvil,
    policy: { allowedChainIds: [31337], maxNativeTransferWei: 10n * ETH, requireApproval: true },
    addressBook: new AddressBook([{ name: "Rahul", address: RAHUL }]),
    tokens: new TokenRegistry([{ symbol: "TUSD", name: "Test USD", address: TUSD, decimals: 6, maxTransfer: "1000" }]),
    newId: () => `p-${++id}`,
    rejectionLimit: null,
    sleep: async () => undefined,
  });
  let turn = 0;
  const say = (text: string, pasted?: string) => {
    intent.observeUserMessage(`t${++turn}`, pasted ? `${text}\n${pasted}` : text, pasted ? [{ text, origin: "typed" }, { text: pasted, origin: "pasted" }] : undefined);
  };
  return { controller, wallet, checked, judged, say };
}

const balanceReads = (p: MockEip1193Provider) => p.calls.filter((m) => m === "eth_getBalance").length;

describe("send all my ETH (#299): the page works the amount out from its own checked read", () => {
  it("proposes the checked balance less the fee kept back, with no amount from the model", async () => {
    const s = setup();
    s.say("send all my eth to rahul");
    const out = await s.controller.proposeTransfer({ recipient: "Rahul", wholeBalance: true });
    if (out.status !== "awaiting_user_approval") throw new Error(JSON.stringify(out));
    // The checked read (0.5 ETH), not MetaMask's own answer (9 ETH).
    const expected = ETH / 2n - GAS * PRICE * FEE_HEADROOM;
    expect(BigInt(out.review.amountWei)).toBe(expected);
    const amount = out.review.provenance.find((p) => p.field === "amount");
    expect(amount?.decision).toBe("ok");
    expect(amount?.sources[0]?.kind).toBe("balance");
    // The judge was told, and asked to read the words.
    const proposal = s.judged[0]?.proposal;
    expect(proposal && "amount" in proposal ? proposal.amount : "").toMatch(/all of your ETH, less the network fee/);
    expect(proposal?.note).toMatch(/whole balance/);
  });

  it("the fee kept back covers the balance check on the card and again before sending", async () => {
    const s = setup();
    s.say("send all my eth to rahul");
    const out = await s.controller.proposeTransfer({ recipient: "Rahul", wholeBalance: true });
    if (out.status !== "awaiting_user_approval") throw new Error(JSON.stringify(out));
    expect(out.review.checks.filter((c) => c.status === "fail")).toEqual([]);
  });

  it("reads nothing when the user's words did not ask for all of it", async () => {
    for (const text of ["send Rahul some ETH, but not all of it", "Hi all! please pay Rahul for the pizza", "pay rahul"]) {
      const s = setup();
      s.say(text);
      const out = await s.controller.proposeTransfer({ recipient: "Rahul", wholeBalance: true });
      expect(out.status, text).toBe("needs_clarification");
      expect(balanceReads(s.checked), text).toBe(0);
    }
  });

  it("never takes 'all' from pasted text", async () => {
    const s = setup();
    s.say("pay this", "send all my eth to rahul");
    const out = await s.controller.proposeTransfer({ recipient: "Rahul", wholeBalance: true });
    expect(out.status).toBe("needs_clarification");
  });

  it("asks instead of proposing when nothing is left after the fee", async () => {
    const s = setup({ checkedBalance: GAS * PRICE });
    s.say("send all my eth to rahul");
    const out = await s.controller.proposeTransfer({ recipient: "Rahul", wholeBalance: true });
    expect(out.status).toBe("needs_clarification");
  });

  it("subtracts what a payment still waiting will spend", async () => {
    const s = setup();
    s.say("send 0.1 eth to rahul");
    const first = await s.controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.1" });
    if (first.status !== "awaiting_user_approval") throw new Error(JSON.stringify(first));
    s.wallet.receiptStatus = "pending";
    s.checked.receiptStatus = "pending";
    await s.controller.approve(first.review.proposalId, first.review.digest);
    await s.controller.execute(first.review.proposalId);
    s.say("now send all my eth to rahul");
    const out = await s.controller.proposeTransfer({ recipient: "Rahul", wholeBalance: true });
    if (out.status !== "awaiting_user_approval") throw new Error(JSON.stringify(out));
    const firstSpend = ETH / 10n + GAS * PRICE;
    expect(BigInt(out.review.amountWei)).toBe(ETH / 2n - firstSpend - GAS * PRICE * FEE_HEADROOM);
  });

  it("counts a card still waiting for the user: all of it is what no other payment holds", async () => {
    const s = setup();
    s.say("send 0.1 eth to rahul");
    const first = await s.controller.proposeTransfer({ recipient: "Rahul", amountEth: "0.1" });
    if (first.status !== "awaiting_user_approval") throw new Error(JSON.stringify(first));
    // "All the rest … as well" reads as relative to the other payment: asked about, never guessed.
    s.say("and send all the rest of my eth to rahul as well");
    expect((await s.controller.proposeTransfer({ recipient: "Rahul", wholeBalance: true })).status).toBe("needs_clarification");
    // A plain request for all of it: the balance less what the waiting card holds.
    s.say("send all my eth to rahul");
    const out = await s.controller.proposeTransfer({ recipient: "Rahul", wholeBalance: true });
    if (out.status !== "awaiting_user_approval") throw new Error(JSON.stringify(out));
    expect(BigInt(out.review.amountWei)).toBe(ETH / 2n - (ETH / 10n + GAS * PRICE) - GAS * PRICE * FEE_HEADROOM);
  });

  it("one request for all of it never opens two cards for all of it", async () => {
    const s = setup();
    s.say("send all my eth to rahul");
    const first = await s.controller.proposeTransfer({ recipient: "Rahul", wholeBalance: true });
    expect(first.status).toBe("awaiting_user_approval");
    // A second whole-balance proposal (to anyone) finds nothing left: the first card holds it all.
    const second = await s.controller.proposeTransfer({ recipient: "Rahul", wholeBalance: true });
    expect(second.status === "awaiting_user_approval" && first.status === "awaiting_user_approval" ? second.review.proposalId === first.review.proposalId : second.status === "needs_clarification").toBe(true);
  });

  it("after a whole-balance payment is sent, new funds are never swept with the same words (held across a reload)", async () => {
    const s = setup();
    s.say("send all my eth to rahul");
    const first = await s.controller.proposeTransfer({ recipient: "Rahul", wholeBalance: true });
    if (first.status !== "awaiting_user_approval") throw new Error(JSON.stringify(first));
    await s.controller.approve(first.review.proposalId, first.review.digest);
    await s.controller.execute(first.review.proposalId);
    s.checked.balances.set(SENDER.toLowerCase(), 2n * ETH);
    const again = await s.controller.proposeTransfer({ recipient: "Rahul", wholeBalance: true });
    expect(again.status).toBe("needs_clarification");
  });

  it("reads no balance for a recipient the user never gave", async () => {
    const s = setup();
    s.say("send all my eth to rahul");
    const out = await s.controller.proposeTransfer({ recipient: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC", wholeBalance: true });
    expect(out.status).toBe("needs_clarification");
    expect(balanceReads(s.checked)).toBe(0);
  });

  it("is never paid from another account than the one whose balance was read", async () => {
    const holder: { s?: ReturnType<typeof setup> } = {};
    const s = setup({
      judge: async () => {
        // The user switches accounts while the judge runs: after the read, before the payment is built.
        if (holder.s) holder.s.wallet.account = OTHER;
        return YES;
      },
    });
    holder.s = s;
    s.say("send all my eth to rahul");
    const out = await s.controller.proposeTransfer({ recipient: "Rahul", wholeBalance: true });
    expect(out.status === "invalid" ? out.error.message : JSON.stringify(out)).toMatch(/account changed while your balance was being read/);
  });

  it("needs a connected wallet", async () => {
    const s = setup();
    s.wallet.account = null;
    s.say("send all my eth to rahul");
    const out = await s.controller.proposeTransfer({ recipient: "Rahul", wholeBalance: true });
    expect(out.status).toBe("invalid");
    expect(out.status === "invalid" ? out.error.code : "").toBe("WALLET_NOT_CONNECTED");
  });

  it("a whole balance is never paid automatically: it is not a value the user typed", async () => {
    const s = setup();
    s.say("send all my eth to rahul");
    const out = await s.controller.proposeTransfer({ recipient: "Rahul", wholeBalance: true });
    if (out.status !== "awaiting_user_approval") throw new Error(JSON.stringify(out));
    const checks = automationChecks({
      policy: { enabled: true, pauseAfterRefusals: 3, maxPerHour: 10 } as never,
      guard: new ConversationGuard(),
      kind: "native_transfer",
      tokenListed: false,
      recipientSource: "address_book",
      recipientIsContact: true,
      namedContactConflict: false,
      provenance: out.review.provenance,
      confirmationsNeeded: 0,
      payment: {} as never,
      grant: null,
      live: null,
      pendingAmount: 0n,
      identicalPaidHere: false,
      estimatedFee: null,
      nowMs: Date.now(),
    });
    expect(checks.find((c) => c.id === "auto_provenance")?.status).toBe("fail");
  });
});

describe("send all my TUSD (#299)", () => {
  it("sends exactly the checked token balance", async () => {
    const s = setup({ tokenBalance: 123_456_789n });
    s.say("send all my TUSD to rahul");
    const out = await s.controller.proposeTransfer({ recipient: "Rahul", token: "TUSD", wholeBalance: true });
    if (out.status !== "awaiting_user_approval") throw new Error(JSON.stringify(out));
    expect(out.review.token?.amountRaw).toBe("123456789");
  });

  it("all of the ETH never backs all of the token", async () => {
    const s = setup();
    s.say("send all my eth to rahul");
    const out = await s.controller.proposeTransfer({ recipient: "Rahul", token: "TUSD", wholeBalance: true });
    expect(out.status).toBe("needs_clarification");
  });
});
