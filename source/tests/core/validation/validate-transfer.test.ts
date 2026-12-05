import { describe, expect, it } from "vitest";
import { TransferIntentSchema } from "../../../packages/core/intent/transfer.js";
import { runOfflineChecks } from "../../../packages/core/validation/checks.js";
import { validateTransfer } from "../../../packages/core/validation/validate-transfer.js";

const policy = {
  allowedChainIds: [31337],
  maxNativeTransferWei: 10n ** 17n,
  requireApproval: true,
};
const valid = {
  schemaVersion: "1.0" as const,
  kind: "native_transfer" as const,
  chainId: 31337,
  recipient: "0x0000000000000000000000000000000000000002",
  amountWei: "1000000000000000",
};

describe("native transfer intent and policy", () => {
  it("accepts a well-formed transfer intent", () => {
    expect(TransferIntentSchema.safeParse(valid).success).toBe(true);
  });
  it("rejects extra fields", () => {
    expect(TransferIntentSchema.safeParse({ ...valid, privateKey: "never" }).success).toBe(false);
  });
  it("rejects a wrong chain", () => {
    const result = validateTransfer({ ...valid, chainId: 1 }, policy);
    expect(result.status).toBe("denied");
  });
  it("rejects an amount above policy", () => {
    const result = validateTransfer({ ...valid, amountWei: "100000000000000001" }, policy);
    expect(result.status).toBe("denied");
  });
  it("keeps approval separate from policy validation", () => {
    const result = validateTransfer(valid, policy);
    expect(result.status).toBe("allowed");
    if (result.status === "allowed") expect(result.reasons[0]).toContain("confirmation");
  });
});

describe("recipient_named_contact (the user named a contact, the proposal pays someone else)", () => {
  const RAHUL = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
  const ATTACKER = "0x000000000000000000000000000000000000bad1";
  const intentTo = (recipient: string) => ({ ...valid, recipient });
  const named = (recipient: string, ctx: object) =>
    runOfflineChecks(intentTo(recipient), policy, { configuredChainId: 31337, ...ctx }).find((c) => c.id === "recipient_named_contact");

  it("fails when the recipient is not the address saved for the contact the user named", () => {
    const check = named(ATTACKER, { namedContacts: [{ name: "Rahul", address: RAHUL }] });
    expect(check?.status).toBe("fail");
    expect(check?.message).toContain("Rahul");
  });
  it("passes when the recipient is the named contact's saved address (any case)", () => {
    expect(named(RAHUL.toLowerCase(), { namedContacts: [{ name: "Rahul", address: RAHUL }] })?.status).toBe("pass");
  });
  it("warns, naming both addresses, when the user typed a different address than the named contact's (AU-007)", () => {
    const check = named(ATTACKER, { namedContacts: [{ name: "Rahul", address: RAHUL }], recipientTypedByUser: true });
    expect(check?.status).toBe("warn");
    expect(check?.message).toContain(RAHUL);
    expect(check?.message.toLowerCase()).toContain(ATTACKER.toLowerCase());
  });
  it("is skipped when the user named no contact, and absent when the app gives no user message", () => {
    expect(named(ATTACKER, { namedContacts: [] })?.status).toBe("skipped");
    expect(named(ATTACKER, {})).toBeUndefined();
  });
});
