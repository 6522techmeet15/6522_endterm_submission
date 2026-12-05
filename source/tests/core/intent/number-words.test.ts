import { getAddress } from "ethers";
import { describe, expect, it } from "vitest";
import { Eip1193Wallet } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import { MockEip1193Provider } from "../../helpers/mock-eip1193.js";
import { NETWORKS } from "../../../packages/shared/config/networks.js";
import { AccessController } from "../../../packages/core/controller/access-controller.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import { createIntentLayerV12 } from "../../../packages/core/intent/index.js";
import { amountsInDigits, exactNumberWords, numberWordsAt } from "../../../packages/core/intent/number-words.js";
import { AgentToolRegistry } from "../../../packages/core/tools/registry.js";

const read = (text: string) => numberWordsAt(text, 0);

describe("numbers written in words", () => {
  it("reads well-made numbers exactly", () => {
    for (const [text, value] of [
      ["zero", "0"], ["seven", "7"], ["twelve", "12"], ["twenty", "20"], ["twenty five", "25"], ["twenty-five", "25"],
      ["a hundred", "100"], ["one hundred five", "105"], ["two hundred and fifty", "250"], ["twenty one hundred", "2100"],
      ["three thousand", "3000"], ["three thousand two hundred", "3200"], ["a thousand and five", "1005"],
      ["two hundred thousand", "200000"], ["one million two hundred thousand", "1200000"], ["two lakh", "200000"],
      ["one point five", "1.5"], ["zero point zero five", "0.05"], ["Twenty", "20"], ["TWENTY FIVE", "25"],
    ] as const) {
      expect(read(text)?.value, text).toBe(value);
      expect(read(text)?.fuzzy, text).toBe(false);
    }
  });

  it("never adds up words that make no number", () => {
    for (const text of ["five four", "twenty twenty", "ten five", "twelve three", "thousand thousand", "two thousand three million", "twenty zero", "two hundred five hundred"]) {
      expect(read(text)?.value, text).toBeNull();
    }
  });

  it("stops at the first word that is no number word, and drops a trailing and / point / a", () => {
    expect(read("twenty eth")).toMatchObject({ raw: "twenty", value: "20", end: 6 });
    expect(read("twenty and priya")).toMatchObject({ raw: "twenty", value: "20" });
    expect(read("five point")).toMatchObject({ raw: "five", value: "5" });
    expect(read("a lot")).toBeNull();
    expect(read("and five")).toBeNull();
    expect(read("half")).toBeNull();
  });

  it("reads a misspelling one edit away from one long number word, and marks it", () => {
    for (const [text, value] of [["twnety", "20"], ["fourty", "40"], ["hundered", "100"], ["thousnd", "1000"], ["tewlve", "12"], ["fiftty", "50"]] as const) {
      expect(read(text), text).toMatchObject({ value, fuzzy: true });
    }
    expect(read("two hundered")).toMatchObject({ value: "200", fuzzy: true });
  });

  it("never fuzzy-matches short words or ordinary words one letter away", () => {
    for (const text of ["then", "tan", "sit", "too", "nin", "there", "forth", "fifth", "sixth", "eighth", "zillion"]) {
      expect(read(text), text).toBeNull();
    }
  });

  it("an argument takes exact words only", () => {
    expect(exactNumberWords(" twenty ")).toBe("20");
    expect(exactNumberWords("twenty eth")).toBeNull();
    expect(exactNumberWords("twnety")).toBeNull();
    expect(amountsInDigits({ recipient: "Rahul", amountEth: "twenty" })).toEqual({ ok: true, args: { recipient: "Rahul", amountEth: "20" } });
    expect(amountsInDigits({ token: "USDC", amount: "two hundred and fifty" })).toEqual({ ok: true, args: { token: "USDC", amount: "250" } });
    expect(amountsInDigits({ amountUsd: "ten" })).toEqual({ ok: true, args: { amountUsd: "10" } });
    const digits = { recipient: "Rahul", amountEth: "0.1" };
    expect(amountsInDigits(digits)).toEqual({ ok: true, args: digits });
    expect(amountsInDigits({ amountEth: "lots" })).toEqual({ ok: true, args: { amountEth: "lots" } }); // the normal checks refuse it
    const typo = amountsInDigits({ amountEth: "twnety" });
    expect(typo.ok).toBe(false);
    expect(!typo.ok && typo.message).toContain("it may mean 20");
    expect(amountsInDigits({ amountEth: "five four" }).ok).toBe(false);
  });
});

const SENDER = getAddress("0x0000000000000000000000000000000000000a11");
const RAHUL = getAddress("0x90F79bf6EB2c4f870365E785982E1f101E93b906");
const FIFTY = getAddress("0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65");

function setup() {
  const provider = new MockEip1193Provider({ account: SENDER, balances: { [SENDER]: 1000n * 10n ** 18n }, gasEstimate: 21_000n, gasPrice: 1_000_000_000n });
  const intent = createIntentLayerV12();
  const addressBook = new AddressBook([
    { name: "Rahul", address: RAHUL },
    { name: "Fifty Cent", address: FIFTY },
  ]);
  let id = 0;
  let turn = 0;
  let latest = "";
  const controller = new AccessController({
    wallet: new Eip1193Wallet(provider),
    network: NETWORKS.anvil,
    policy: { allowedChainIds: [31337], maxNativeTransferWei: 1000n * 10n ** 18n, requireApproval: true },
    addressBook,
    intentLayer: intent,
    currentUserRequest: () => latest,
    newId: () => `p-${++id}`,
    rejectionLimit: null,
  });
  const registry = new AgentToolRegistry(controller.agentPort(), addressBook);
  const say = (text: string) => {
    latest = text;
    intent.observeUserMessage(`t${++turn}`, text);
  };
  const compute = async (expression: string) => {
    const args = JSON.stringify({ expression });
    intent.observeToolResult(`t${turn}`, "compute_amount", await registry.dispatch("compute_amount", args), args);
  };
  const propose = (amountEth: string, recipient = "Rahul") => controller.proposeTransfer({ recipient, amountEth });
  return { say, compute, propose };
}

type Outcome = Awaited<ReturnType<AccessController["proposeTransfer"]>>;
const created = (out: Outcome) => {
  if (out.status !== "awaiting_user_approval") throw new Error(JSON.stringify(out));
  return out.review;
};

describe("intent-v12: amounts the user wrote in words", () => {
  it("\"send twenty eth to rahul\": the model's 20 is the user's own amount, no tick", async () => {
    const s = setup();
    s.say("send twenty eth to rahul");
    const review = created(await s.propose("20"));
    expect(review.requiredConfirmations).toEqual([]);
    expect(review.provenance.map((p) => [p.field, p.decision])).toEqual([["recipient", "ok"], ["amount", "ok"]]);
  });

  it("in privacy mode the server puts \"twenty\" back as written: it is paid as 20", async () => {
    const s = setup();
    s.say("send twenty eth to rahul");
    const review = created(await s.propose("twenty"));
    expect(review.requiredConfirmations).toEqual([]);
    expect(review.amountWei).toBe((20n * 10n ** 18n).toString());
  });

  it("reads longer numbers and decimals in words", async () => {
    for (const [text, amount] of [
      ["pay rahul two hundred and fifty eth", "250"],
      ["send one point five ether to rahul", "1.5"],
      ["give rahul twenty-five ETH please", "25"],
    ] as const) {
      const s = setup();
      s.say(text);
      expect(created(await s.propose(amount)).requiredConfirmations, text).toEqual([]);
    }
  });

  it("a misspelt number is never taken as a value: the user confirms it with a button, then it is paid", async () => {
    const s = setup();
    s.say("send twnety eth to rahul");
    const asked = await s.propose("20");
    expect(asked.status).toBe("needs_clarification");
    expect(JSON.stringify(asked)).toContain("AMOUNT_UNCLEAR");
    expect(JSON.stringify(asked)).toContain("20 ETH");
    s.say("20 ETH"); // the button's reply
    expect(created(await s.propose("20")).requiredConfirmations).toEqual([]);
  });

  it("a misspelt number passed as the amount is refused with a question for the user", async () => {
    const s = setup();
    s.say("send twnety eth to rahul");
    const out = await s.propose("twnety");
    expect(out.status).not.toBe("awaiting_user_approval");
    expect(JSON.stringify(out)).toContain("write the amount in digits");
  });

  it("a number word is an amount only before a unit, and never inside a contact's name", async () => {
    const s = setup();
    s.say("send 0.1 eth to fifty cent");
    const review = created(await s.propose("0.1", "Fifty Cent"));
    expect(review.requiredConfirmations).toEqual([]);

    const t = setup();
    t.say("send rahul twenty"); // no unit: not read as an amount, so the model must ask
    expect((await t.propose("20")).status).toBe("needs_clarification");
  });

  it("works with compute_amount: half of twenty eth", async () => {
    const s = setup();
    s.say("send half of twenty eth to rahul");
    await s.compute("twenty / 2"); // the server put <AMT_1> back as "twenty"
    const review = created(await s.propose("10"));
    const amount = review.provenance.find((p) => p.field === "amount");
    expect(amount?.sources.find((x) => x.kind === "computed")).toMatchObject({ formula: "20 ÷ 2 = 10 ETH" });
  });
});
