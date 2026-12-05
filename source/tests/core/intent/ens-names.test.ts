import { getAddress } from "ethers";
import { describe, expect, it } from "vitest";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { MockEip1193Provider } from "../../helpers/mock-eip1193.js";
import { installTestEns, TEST_ENS, TEST_ENS_CONFIG } from "../../helpers/mock-ens.js";
import { NETWORKS } from "../../../packages/shared/config/networks.js";
import { AccessController } from "../../../packages/core/controller/access-controller.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import { createMcpIntentLayer } from "../../../packages/core/intent/mcp.js";
import { groundUserForm } from "../../../packages/core/intent/form.js";
import type { GroundContext } from "../../../packages/core/intent/layer.js";

const SENDER = getAddress("0x0000000000000000000000000000000000000a11");
const RAHUL = TEST_ENS.names["rahul.eth"];
const ALICE = TEST_ENS.names["alice.eth"];

function setup() {
  const provider = new MockEip1193Provider({ account: SENDER, balances: { [SENDER]: 10n ** 19n }, gasEstimate: 21_000n, gasPrice: 1_000_000_000n });
  installTestEns(provider);
  let id = 0;
  const controller = new AccessController({
    wallet: new Eip1193Wallet(provider),
    network: NETWORKS.anvil,
    policy: { allowedChainIds: [31337], maxNativeTransferWei: 10n ** 18n, requireApproval: true },
    addressBook: new AddressBook([{ name: "Rahul", address: RAHUL }]),
    intentLayer: createMcpIntentLayer(),
    newId: () => `p-${++id}`,
    rejectionLimit: null,
    ens: TEST_ENS_CONFIG,
  });
  return { controller };
}

type Outcome = Awaited<ReturnType<AccessController["proposeTransfer"]>>;
function created(out: Outcome) {
  if (out.status !== "awaiting_user_approval") throw new Error(JSON.stringify(out));
  return out.review;
}

describe("MCP mode and the Direct form: ENS names", () => {
  it("MCP: the user ticks the address of a name the assistant gave", async () => {
    const s = setup();
    const review = created(await s.controller.proposeTransfer({ recipient: "alice.eth", amountEth: "0.05" }));
    expect(review.recipient).toBe(ALICE);
    expect(review.recipientSource).toBe("ens");
    expect(review.requiredConfirmations.map((c) => c.prompt).join(" ")).toContain("gave the ENS name alice.eth");
    const contact = created(await s.controller.proposeTransfer({ recipient: "rahul.eth", amountEth: "0.05" }));
    expect(contact.requiredConfirmations).toEqual([]);
  });

  it("the form grounds an ENS name in two steps, like a proposal", () => {
    const base: GroundContext = { addressBook: new AddressBook([]), configuredChainId: 31337 };
    expect(groundUserForm({ recipient: "Alice.eth", asset: "ETH", amount: "0.05" }, base)).toEqual({ kind: "needs_ens", name: "alice.eth" });
    const out = groundUserForm({ recipient: "Alice.eth", asset: "ETH", amount: "0.05" }, { ...base, ens: { name: "alice.eth", address: ALICE as `0x${string}`, network: "Anvil Local" } });
    expect(out.kind === "intent" && out.intent.recipient).toBe(ALICE);
    expect(out.kind === "intent" && out.recipientName).toBe("alice.eth");
    expect(out.kind === "intent" && out.confirmations.map((c) => c.field)).toEqual(["recipient"]);
  });
});
