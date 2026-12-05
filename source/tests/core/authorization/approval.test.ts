import { describe, expect, it } from "vitest";
import { approvalDigest } from "../../../packages/core/authorization/approval.js";

const tx = { chainId: 31337, from: "0x0000000000000000000000000000000000000001" as const, to: "0x0000000000000000000000000000000000000002" as const, value: 1n, data: "0x" as const };

describe("approval digest", () => {
  it("is deterministic", () => expect(approvalDigest(tx)).toBe(approvalDigest(tx)));
  it("changes when transaction fields change", () => {
    expect(approvalDigest(tx)).not.toBe(approvalDigest({ ...tx, value: 2n }));
  });
});
