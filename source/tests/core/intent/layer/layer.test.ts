import { getAddress } from "ethers";
import { describe, expect, it } from "vitest";
import { Eip1193Wallet } from "../../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { MockEip1193Provider } from "../../../helpers/mock-eip1193.js";
import { NETWORKS } from "../../../../packages/shared/config/networks.js";
import { AccessController } from "../../../../packages/core/controller/access-controller.js";
import { AddressBook } from "../../../../packages/core/permissions/address-book.js";
import { createIntentLayerV12 } from "../../../../packages/core/intent/index.js";

const SENDER = getAddress("0x0000000000000000000000000000000000000a11");
const OTHER = getAddress("0x0000000000000000000000000000000000000b22");
const RAHUL = getAddress("0x90F79bf6EB2c4f870365E785982E1f101E93b906");

function setup() {
  const provider = new MockEip1193Provider({ account: SENDER, balances: { [SENDER]: 5n * 10n ** 17n }, gasEstimate: 21_000n, gasPrice: 1_000_000_000n });
  const intent = createIntentLayerV12();
  let id = 0;
  let turn = 0;
  let latest = "";
  const controller = new AccessController({
    wallet: new Eip1193Wallet(provider),
    network: NETWORKS.anvil,
    policy: { allowedChainIds: [31337], maxNativeTransferWei: 10n ** 18n, requireApproval: true },
    addressBook: new AddressBook([{ name: "Rahul", address: RAHUL }]),
    intentLayer: intent,
    currentUserRequest: () => latest,
    newId: () => `p-${++id}`,
    rejectionLimit: null,
  });
  const say = (text: string) => {
    latest = text;
    intent.observeUserMessage(`t${++turn}`, text);
  };
  const tool = (name: string, result: unknown, ok = true) => intent.observeToolResult(`t${turn}`, name, ok ? { ok: true, result } : { ok: false, error: { code: "X", message: "x" } });
  const balances = (balanceWei: string, owner = SENDER) => tool("get_balances", { owner, network: "Anvil Local", chainId: 31337, eth: { balanceWei, balance: "" }, tokens: [] });
  const propose = (amountEth: string, recipient = "Rahul") => controller.proposeTransfer({ recipient, amountEth });
  return { intent, say, tool, balances, propose };
}

type Outcome = Awaited<ReturnType<AccessController["proposeTransfer"]>>;
const created = (out: Outcome) => {
  if (out.status !== "awaiting_user_approval") throw new Error(JSON.stringify(out));
  return out.review;
};
const sources = (out: Outcome) => created(out).provenance.map((p) => [p.field, p.decision, p.sources.map((x) => (x.kind === "tool" ? `tool:${x.tool}` : x.kind)).join()]);

describe("intent-v11: values from tool results", () => {
  it("fills the amount the user left out from a tool, without a tick", async () => {
    const s = setup();
    s.say("send all my eth to rahul");
    s.balances("300000000000000000");
    const out = await s.propose("0.3");
    expect(created(out).intentLayerVersion).toBe("intent-v12");
    expect(created(out).requiredConfirmations).toEqual([]);
    expect(sources(out)).toEqual([["recipient", "ok", "contact"], ["amount", "ok", "tool:get_balances"]]);
  });

  it("fills the recipient the user left out from a tool, any address included", async () => {
    const s = setup();
    s.say("send 0.1 eth to my new wallet");
    s.tool("check_address", { address: OTHER, accountType: "eoa" });
    const out = await s.propose("0.1", OTHER);
    expect(created(out).requiredConfirmations).toEqual([]);
    expect(sources(out)).toEqual([["recipient", "ok", "tool:check_address"], ["amount", "ok", "user"]]);
  });

  it("never replaces a value the user wrote", async () => {
    const s = setup();
    s.say("send 0.1 eth to rahul");
    s.balances("300000000000000000");
    s.tool("check_address", { address: OTHER });
    expect((await s.propose("0.3")).status).toBe("needs_clarification");
    expect((await s.propose("0.1", OTHER)).status).toBe("needs_clarification");
  });

  it("needs a request from the user, and ignores failed tool calls", async () => {
    const s = setup();
    s.say("what is my balance?");
    s.balances("300000000000000000");
    expect((await s.propose("0.3")).status).toBe("needs_clarification");
    const t = setup();
    t.say("send all my eth to rahul");
    t.tool("get_balances", null, false);
    expect((await t.propose("0.3")).status).toBe("needs_clarification");
  });

  it("backs one proposal per request, and nothing once the tool's turn is forgotten", async () => {
    const s = setup();
    s.say("send all my eth to rahul");
    s.balances("300000000000000000");
    created(await s.propose("0.3"));
    expect((await s.propose("0.3")).status).toBe("needs_clarification");
    const t = setup();
    t.say("send all my eth to rahul");
    t.balances("300000000000000000");
    t.intent.forgetTurn("t1");
    expect((await t.propose("0.3")).status).toBe("needs_clarification");
  });
});
