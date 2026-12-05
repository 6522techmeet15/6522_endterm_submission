import { describe, expect, it } from "vitest";
import type { GrantRequest } from "../../../../packages/core/permissions/grant.js";
import type { Address } from "../../../../packages/core/wallet/types.js";
import { buildPermissionRequest, checkSupport, parsePermissionResponse, parseSupported, requestPermission } from "../../../../packages/adapters/wallets/metamask/advanced-permissions.js";

const USER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as Address;
const SESSION = "0x1111111111111111111111111111111111111111" as Address;
const PRIYA = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as Address;
const USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238" as Address;

const req = (over: Partial<GrantRequest> = {}): GrantRequest => ({
  chainId: 11155111,
  account: USER,
  sessionAccount: SESSION,
  asset: { kind: "native" },
  periodAmount: 10n ** 16n,
  periodSeconds: 86400,
  startTime: 1_800_000_000,
  expiry: 1_800_604_800,
  payees: [PRIYA],
  ...over,
});

describe("buildPermissionRequest", () => {
  it("matches the wire format of @metamask/smart-accounts-kit 2.0.0 for native and ERC-20 periodic permissions", async () => {
    // The kit's own encoder, run against a fake client (analytics off for this process).
    process.env.DO_NOT_TRACK = "1";
    const { requestExecutionPermissions } = await import("@metamask/smart-accounts-kit/actions");
    const sent: unknown[] = [];
    const client = { chain: { id: 11155111 }, request: async (args: { params: unknown[] }) => (sent.push(args.params[0]), []) };
    const kitParams = (r: GrantRequest) => ({
      chainId: r.chainId,
      from: r.account,
      to: r.sessionAccount,
      expiry: r.expiry,
      payee: [...r.payees],
      permission:
        r.asset.kind === "native"
          ? { type: "native-token-periodic", isAdjustmentAllowed: false, data: { periodAmount: r.periodAmount, periodDuration: r.periodSeconds, startTime: r.startTime, justification: "J" } }
          : { type: "erc20-token-periodic", isAdjustmentAllowed: false, data: { tokenAddress: r.asset.token, periodAmount: r.periodAmount, periodDuration: r.periodSeconds, startTime: r.startTime, justification: "J" } },
    });
    for (const r of [req(), req({ asset: { kind: "erc20", token: USDC } })]) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await requestExecutionPermissions(client as any, [kitParams(r) as any]);
      expect(buildPermissionRequest(r, "J")).toEqual(sent.pop());
    }
  });

  it("can leave the account to MetaMask (no `from`)", () => {
    expect(buildPermissionRequest(req(), "J", { includeFrom: false })).not.toHaveProperty("from");
    expect(buildPermissionRequest(req(), "J")).toHaveProperty("from", USER);
  });

  it("asks for no recipient rule only when the user listed none", () => {
    const rules = buildPermissionRequest(req({ payees: [] }), "J").rules as { type: string }[];
    expect(rules.map((r) => r.type)).toEqual(["expiry"]);
  });
});

describe("requestPermission", () => {
  it("refuses an answer with zero or several permissions", async () => {
    await expect(requestPermission({ request: async () => [] }, req(), "J")).rejects.toThrow(/exactly one granted permission\. Update MetaMask/);
    await expect(requestPermission({ request: async () => [{}, {}] }, req(), "J")).rejects.toThrow("exactly one");
  });
});

describe("parsePermissionResponse", () => {
  const base = { chainId: "0xaa36a7", from: USER, to: SESSION, delegationManager: "0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3", context: "0x" };
  it.each([
    ["not an object", "x"],
    ["no chain ID", { ...base, chainId: 5 }],
    ["no session account", { ...base, to: "nope" }],
    ["an invalid account", { ...base, from: "0x12" }],
    ["no DelegationManager", { ...base, delegationManager: undefined }],
    ["an empty context", base],
    ["a context that is not delegations", { ...base, context: "0x1234" }],
  ])("refuses %s", (_name, item) => {
    expect(() => parsePermissionResponse(item)).toThrow();
  });
});

describe("supported permissions", () => {
  const raw = {
    "native-token-periodic": { chainIds: ["0xaa36a7", "0x1"], ruleTypes: ["expiry", "payee", "redeemer"] },
    "erc20-token-periodic": { chainIds: ["0xaa36a7"], ruleTypes: ["expiry"] },
    junk: 5,
  };
  const parsed = parseSupported(raw);

  it("reads chain IDs and rule types, skipping malformed entries", () => {
    expect(parsed["native-token-periodic"]).toEqual({ chainIds: [11155111, 1], ruleTypes: ["expiry", "payee", "redeemer"] });
    expect(parsed.junk).toBeUndefined();
  });

  it("says whether a type, chain and recipient rule are available", () => {
    expect(checkSupport(parsed, "native-token-periodic", 11155111)).toMatchObject({ supported: true, payeeRule: true });
    expect(checkSupport(parsed, "native-token-periodic", 31337).supported).toBe(false);
    expect(checkSupport({}, "native-token-periodic", 11155111).reasons[0]).toContain("does not offer");
  });

  it("refuses a wallet that cannot limit recipients: every permission names them", () => {
    const check = checkSupport(parsed, "erc20-token-periodic", 11155111);
    expect(check).toMatchObject({ supported: false, payeeRule: false });
    expect(check.reasons).toContain("The wallet cannot limit recipients for this permission.");
  });

  it("refuses an answer that is not an object", () => {
    expect(() => parseSupported(null)).toThrow();
  });
});
