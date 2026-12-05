import {
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  toFunctionSelector,
} from "viem";
import { describe, expect, it } from "vitest";
import { toRpcCall } from "../../../packages/adapters/wallets/browser/eip1193-wallet.js";
import type { Address, Hex } from "../../../packages/core/wallet/types.js";
import { DELEGATION_MANAGER_ABI, disableDelegationCalldata } from "../../../packages/adapters/wallets/session/delegation-redeemer.js";
import { DELEGATION_FRAMEWORK } from "../../../packages/shared/config/delegation.js";
import { AccessLayerError } from "../../../packages/shared/errors/errors.js";
import { ROOT_AUTHORITY, type DecodedDelegation } from "../../../packages/core/permissions/grant.js";
import { encodeApprove, encodeTransfer } from "../../../packages/core/tokens/erc20.js";
import {
  disableDelegationCall,
  erc20ApproveCall,
  erc20TransferCall,
  MAX_AUTOMATION_BATCH_CALLS,
  nativeTransferCall,
  revokeApprovalCalls,
  sweepCalls,
  upgradeCalls,
} from "../../../packages/core/automations/batch-calls.js";
import { MAX_BATCH_CALLS } from "../../../packages/core/batch/batch.js";

const a = (hex: string) => getAddress(hex) as Address;
const USER = a("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
const PRIYA = a("0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC");
const BACKUP = a("0x90F79bf6EB2c4f870365E785982E1f101E93b906");
const SESSION = a("0x1111111111111111111111111111111111111111");
const USDC = a("0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238");
const DAI = a("0xff34b3d4aee8ddcd6f9afffb6fe49bd371b8a357");
const OTHER_SPENDER = a("0x2222222222222222222222222222222222222222");
const ZERO = "0x0000000000000000000000000000000000000000" as Address;
/** PRIYA with one letter's case flipped: right length, wrong checksum (a typo). */
const BAD_CHECKSUM = "0x3c44CdDdB6a900fa2b585dd299e03d12FA4293BC" as Address;

const ROUTER = a("0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E");
const FW = DELEGATION_FRAMEWORK.sepolia;
const DM = a(FW.delegationManager);

const ERC20 = (functionName: "transfer" | "approve", to: Address, amount: bigint): Hex =>
  encodeFunctionData({ abi: erc20Abi, functionName, args: [to, amount] });

const invalidArguments = (message: RegExp) => ({ code: "INVALID_ARGUMENTS", message: expect.stringMatching(message) });

function thrown(fn: () => unknown): AccessLayerError {
  try {
    fn();
  } catch (err) {
    if (err instanceof AccessLayerError) return err;
    throw err;
  }
  throw new Error("expected an AccessLayerError");
}

describe("MAX_AUTOMATION_BATCH_CALLS", () => {
  it("is MetaMask's batch limit, 10", () => {
    expect(MAX_AUTOMATION_BATCH_CALLS).toBe(MAX_BATCH_CALLS);
    expect(MAX_AUTOMATION_BATCH_CALLS).toBe(10);
  });
});

describe("nativeTransferCall", () => {
  it("is a plain ETH send with data 0x, which the wallet adapter leaves out for MetaMask", () => {
    const call = nativeTransferCall(PRIYA, 5n * 10n ** 16n);
    expect(call).toEqual({ to: PRIYA, value: 5n * 10n ** 16n, data: "0x" });
    expect(toRpcCall(call)).toStrictEqual({ to: PRIYA.toLowerCase(), value: "0xb1a2bc2ec50000" });
  });

  it("refuses a malformed address, a bad checksum, the zero address and a negative amount", () => {
    expect(thrown(() => nativeTransferCall("0x1234" as Address, 1n))).toMatchObject(invalidArguments(/recipient address is not valid.*Check it/));
    expect(thrown(() => nativeTransferCall(BAD_CHECKSUM, 1n))).toMatchObject(invalidArguments(/recipient address is not valid/));
    expect(thrown(() => nativeTransferCall(ZERO, 1n))).toMatchObject(invalidArguments(/zero address.*lost.*Check it/));
    expect(thrown(() => nativeTransferCall(PRIYA, -1n))).toMatchObject(invalidArguments(/not a valid amount.*Ask again/));
    expect(thrown(() => nativeTransferCall(PRIYA, 1n << 256n))).toMatchObject(invalidArguments(/not a valid amount/));
  });

  it("keeps the address as given (checksummed or lower-case)", () => {
    const lower = PRIYA.toLowerCase() as Address;
    expect(nativeTransferCall(lower, 1n).to).toBe(lower);
    expect(nativeTransferCall(PRIYA, 0n)).toEqual({ to: PRIYA, value: 0n, data: "0x" });
  });
});

describe("erc20TransferCall and erc20ApproveCall", () => {
  it("encode transfer exactly as viem and the app's own ERC-20 encoder do", () => {
    const call = erc20TransferCall(USDC, PRIYA, 12_500_000n);
    expect(call).toEqual({ to: USDC, value: 0n, data: ERC20("transfer", PRIYA, 12_500_000n) });
    expect(call.data).toBe(encodeTransfer(PRIYA, 12_500_000n));
    expect(call.data.slice(0, 10)).toBe("0xa9059cbb");
  });

  it("encode approve exactly as viem and the app's own ERC-20 encoder do", () => {
    const call = erc20ApproveCall(USDC, ROUTER, 100_000_000n);
    expect(call).toEqual({ to: USDC, value: 0n, data: ERC20("approve", ROUTER, 100_000_000n) });
    expect(call.data).toBe(encodeApprove(ROUTER, 100_000_000n));
    expect(call.data.slice(0, 10)).toBe("0x095ea7b3");
    expect(erc20ApproveCall(USDC, ROUTER, 0n).data).toBe(ERC20("approve", ROUTER, 0n));
  });

  it("refuse bad addresses with the app's own message, never viem's", () => {
    const err = thrown(() => erc20TransferCall(BAD_CHECKSUM, PRIYA, 1n));
    expect(err).toMatchObject(invalidArguments(/^The token address is not valid, so nothing was sent\. Check it, then ask again\.$/));
    expect(thrown(() => erc20TransferCall(USDC, ZERO, 1n))).toMatchObject(invalidArguments(/zero address/));
    expect(thrown(() => erc20ApproveCall(USDC, "0xnope" as Address, 0n))).toMatchObject(invalidArguments(/approved contract is not valid/));
    expect(thrown(() => erc20ApproveCall(USDC, ROUTER, -5n))).toMatchObject(invalidArguments(/approval amount is not a valid amount/));
  });
});

describe("upgradeCalls", () => {
  it("is two zero-value calls from the account to itself with no data", () => {
    const calls = upgradeCalls(USER);
    expect(calls).toEqual([
      { to: USER, value: 0n, data: "0x" },
      { to: USER, value: 0n, data: "0x" },
    ]);
    // MetaMask refuses data "0x"; the wallet adapter must leave it out of both calls.
    for (const rpc of calls.map(toRpcCall)) expect(rpc).toStrictEqual({ to: USER.toLowerCase(), value: "0x0" });
  });

  it("refuses an invalid account", () => {
    expect(thrown(() => upgradeCalls("0x12" as Address))).toMatchObject(invalidArguments(/Your account address is not valid/));
  });
});

describe("revokeApprovalCalls", () => {
  it("sets each approval to 0, one call per entry, in the same order", () => {
    const approvals = [
      { token: USDC, spender: ROUTER },
      { token: DAI, spender: OTHER_SPENDER },
      { token: USDC, spender: ROUTER }, // kept: labels are made from the input, one per call
    ];
    expect(revokeApprovalCalls(approvals)).toEqual([
      { to: USDC, value: 0n, data: ERC20("approve", ROUTER, 0n) },
      { to: DAI, value: 0n, data: ERC20("approve", OTHER_SPENDER, 0n) },
      { to: USDC, value: 0n, data: ERC20("approve", ROUTER, 0n) },
    ]);
    expect(revokeApprovalCalls([])).toEqual([]);
  });
});

describe("disableDelegationCall", () => {
  const leaf: DecodedDelegation = {
    delegate: SESSION,
    delegator: USER,
    authority: ROOT_AUTHORITY,
    caveats: [
      { enforcer: FW.enforcers.NativeTokenPeriodTransferEnforcer, terms: `0x${"00".repeat(95)}01` as Hex, args: "0x" },
      { enforcer: FW.enforcers.TimestampEnforcer, terms: `0x${"00".repeat(31)}07` as Hex, args: "0x" },
    ],
    salt: 42n,
    signature: `0x${"ab".repeat(65)}` as Hex,
  };

  it("calls the DelegationManager's disableDelegation with the leaf, carrying no ETH", () => {
    const call = disableDelegationCall(DM, leaf);
    expect(call).toEqual({ to: DM, value: 0n, data: disableDelegationCalldata(leaf) });
    expect(call.data.slice(0, 10)).toBe(toFunctionSelector("disableDelegation((address,address,bytes32,(address,bytes,bytes)[],uint256,bytes))"));
    const decoded = decodeFunctionData({ abi: DELEGATION_MANAGER_ABI, data: call.data });
    expect(decoded.functionName).toBe("disableDelegation");
    if (decoded.functionName !== "disableDelegation") return;
    const [d] = decoded.args;
    expect(d.delegate).toBe(SESSION);
    expect(d.delegator).toBe(USER);
    expect(d.authority).toBe(ROOT_AUTHORITY);
    expect(d.salt).toBe(42n);
    expect(d.signature).toBe(leaf.signature);
    expect(d.caveats.map((c) => ({ enforcer: c.enforcer.toLowerCase(), terms: c.terms, args: c.args }))).toEqual(
      leaf.caveats.map((c) => ({ enforcer: c.enforcer.toLowerCase(), terms: c.terms, args: c.args })),
    );
  });

  it("refuses a leaf it cannot encode with its own message, never the encoder's", () => {
    const err = thrown(() => disableDelegationCall(DM, { ...leaf, authority: "0x12" }));
    expect(err.code).toBe("INVALID_ARGUMENTS");
    expect(err.message).toMatch(/could not be read, so it cannot be turned off from here and nothing was sent\. Ask the assistant/);
    expect(err.message).not.toMatch(/bytes32|size|viem/i);
    expect(thrown(() => disableDelegationCall("0xabc" as Address, leaf))).toMatchObject(invalidArguments(/permission contract is not valid/));
  });
});

describe("sweepCalls", () => {
  const ETH = 10n ** 18n;

  it("moves tokens first and ETH last, keeping the reserve for the network fee", () => {
    const calls = sweepCalls(
      BACKUP,
      {
        nativeWei: 2n * ETH,
        tokens: [
          { token: USDC, amount: 40_000_000n },
          { token: DAI, amount: 3n * ETH },
        ],
      },
      ETH / 100n,
    );
    expect(calls).toEqual([
      { to: USDC, value: 0n, data: ERC20("transfer", BACKUP, 40_000_000n) },
      { to: DAI, value: 0n, data: ERC20("transfer", BACKUP, 3n * ETH) },
      { to: BACKUP, value: 2n * ETH - ETH / 100n, data: "0x" },
    ]);
  });

  it("makes no ETH call when the reserve covers the whole balance", () => {
    const tokens = [{ token: USDC, amount: 1n }];
    expect(sweepCalls(BACKUP, { nativeWei: ETH, tokens }, ETH)).toEqual([{ to: USDC, value: 0n, data: ERC20("transfer", BACKUP, 1n) }]);
    expect(sweepCalls(BACKUP, { nativeWei: ETH, tokens }, 2n * ETH)).toHaveLength(1);
    expect(sweepCalls(BACKUP, { nativeWei: 0n, tokens }, 0n)).toHaveLength(1);
    // One wei above the reserve still moves.
    expect(sweepCalls(BACKUP, { nativeWei: ETH + 1n, tokens: [] }, ETH)).toEqual([{ to: BACKUP, value: 1n, data: "0x" }]);
  });

  it("skips zero token balances and moves a token listed twice only once", () => {
    const calls = sweepCalls(
      BACKUP,
      {
        nativeWei: 0n,
        tokens: [
          { token: USDC, amount: 0n },
          { token: DAI, amount: 5n },
          { token: DAI.toLowerCase() as Address, amount: 5n },
          { token: USDC, amount: 7n },
        ],
      },
      0n,
    );
    expect(calls).toEqual([
      { to: DAI, value: 0n, data: ERC20("transfer", BACKUP, 5n) },
      { to: USDC, value: 0n, data: ERC20("transfer", BACKUP, 7n) },
    ]);
    expect(sweepCalls(BACKUP, { nativeWei: 0n, tokens: [{ token: USDC, amount: 0n }] }, 0n)).toEqual([]);
  });

  it("refuses a bad backup address or a negative reserve", () => {
    expect(thrown(() => sweepCalls(ZERO, { nativeWei: ETH, tokens: [] }, 0n))).toMatchObject(invalidArguments(/backup address is the zero address/));
    expect(thrown(() => sweepCalls(BAD_CHECKSUM, { nativeWei: ETH, tokens: [] }, 0n))).toMatchObject(invalidArguments(/backup address is not valid/));
    expect(thrown(() => sweepCalls(BACKUP, { nativeWei: ETH, tokens: [] }, -1n))).toMatchObject(invalidArguments(/kept for network fees is not a valid amount/));
  });
});
