import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { encodeDelegations, SIGNABLE_DELEGATION_TYPED_DATA } from '@metamask/smart-accounts-kit/utils';
import { createPublicClient, createWalletClient, encodeAbiParameters, encodePacked, getAddress, http, keccak256, pad, parseEther, type Hex as VHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { deployDelegationFramework, delegationFixture } from '../../../scripts/chain/deploy-delegation.js';
import { ROOT_AUTHORITY, verifyGrant, type Grant, type GrantRequest } from '../../../packages/core/permissions/grant.js';
import { DELEGATION_FRAMEWORK, delegationDesignator } from '../../../packages/shared/config/delegation.js';
import type { Address, Hex } from '../../../packages/core/wallet/types.js';
import { parsePermissionResponse } from '../../../packages/adapters/wallets/metamask/advanced-permissions.js';
import {
  DelegationRedeemer,
  disableDelegationCalldata,
  erc20TransferExecution,
  nativeTransferExecution,
  openClaimContext,
  redeemCalldata,
  revertReason,
  type Execution,
} from '../../../packages/adapters/wallets/session/delegation-redeemer.js';
import { MemorySessionKeyStore } from '../../../packages/adapters/wallets/session/session-key.js';
import { DelegationAutomaticExecutor, type SavedGrant } from '../../../packages/adapters/wallets/session/automatic-executor.js';
import { Eip1193Wallet } from '../../../packages/adapters/wallets/browser/eip1193-wallet.js';
import { AccessController } from '../../../packages/core/controller/access-controller.js';
import { createIntentLayerV12 } from '../../../packages/core/intent/index.js';
import { AddressBook } from '../../../packages/core/permissions/address-book.js';
import { ConversationGuard, DEFAULT_AUTOMATION_POLICY } from '../../../packages/core/validation/automation.js';
import { NETWORKS } from '../../../packages/shared/config/networks.js';
import { createJsonRpcTransport } from '../../../packages/adapters/chains/rpc/json-rpc-transport.js';

/**
 * Automatic payments against MetaMask's real Delegation Framework v1.3.0 code (copied from Sepolia
 * by scripts/chain/fetch-delegation-code.ts and put on plain Anvil by scripts/chain/deploy-delegation.ts).
 *
 * The user is Anvil dev account #0, unlocked by the node, so it signs the permission through RPC
 * (no private key in this file). Its code is set to the EIP-7702 designator for MetaMask's
 * stateless delegator, which is what MetaMask's "smart account" upgrade does. The permission is
 * built the way MetaMask's permission screen builds it (empty-calldata rule, per-period limit, end
 * date, recipient list) and then goes through the same parsing and checks as a real wallet answer.
 * The session key is created by the app's MemorySessionKeyStore.
 */
const hasAnvil = spawnSync('anvil', ['--version'], { stdio: 'ignore' }).status === 0;
const PORT = 23545 + Math.floor(Math.random() * 1000);
const URL_ = `http://127.0.0.1:${PORT}`;
const CHAIN_ID = 31337;
const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as Address;
const PRIYA = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC' as Address;
const RAHUL = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' as Address;
const MALLORY = '0x90F79bf6EB2c4f870365E785982E1f101E93b906' as Address;
const TOKEN_DEPLOYER = '0xa0Ee7A142d267C1f36714E4a8F75612F20a79720' as Address; // Anvil #9
const FW = DELEGATION_FRAMEWORK.anvil;
const DAY = 86_400;
const WEEK = 7 * DAY;

describe.skipIf(!hasAnvil)('Anvil integration: automatic payments through MetaMask Delegation Framework', () => {
  let anvil: ChildProcess;
  const rpc = createJsonRpcTransport(URL_);
  const pub = createPublicClient({ transport: http(URL_) });
  const userWallet = createWalletClient({ account: USER, transport: http(URL_) });
  const redeemer = new DelegationRedeemer({ rpcUrl: URL_, chainId: CHAIN_ID, framework: FW });
  const keys = new MemorySessionKeyStore();
  let token: Address;
  let snapshot: string;
  let now: number;

  beforeAll(async () => {
    anvil = spawn('anvil', ['--port', String(PORT), '--chain-id', String(CHAIN_ID), '--silent'], { stdio: 'ignore' });
    let ready = false;
    for (let i = 0; i < 300 && !ready; i++) {
      try {
        await rpc.request({ method: 'eth_chainId' });
        ready = true;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    if (!ready) throw new Error(`anvil did not start on port ${PORT} within 30 s`);
    await deployDelegationFramework(rpc);
    token = await deployTestToken();
  }, 60_000);

  afterAll(() => {
    anvil?.kill();
  });

  beforeEach(async () => {
    snapshot = (await rpc.request({ method: 'evm_snapshot' })) as string;
    // MetaMask's smart-account upgrade: the account's code points at the stateless delegator.
    await rpc.request({ method: 'anvil_setCode', params: [USER, delegationDesignator(FW.statelessDelegator)] });
    now = Number((await pub.getBlock()).timestamp);
  });

  afterEach(async () => {
    await rpc.request({ method: 'evm_revert', params: [snapshot] });
    await keys.remove(USER, CHAIN_ID);
  });

  /* ------------------------------------------------------------------ helpers */

  async function deployTestToken(): Promise<Address> {
    const artifact = JSON.parse(readFileSync(new URL('../../../fixtures/test-token/TestToken.json', import.meta.url), 'utf8')) as { bytecode: VHex };
    const args = encodeAbiParameters(
      [{ type: 'string' }, { type: 'string' }, { type: 'uint8' }, { type: 'address[]' }, { type: 'uint256' }],
      ['Test USD', 'TUSD', 6, [USER], 1_000n * 10n ** 6n],
    );
    const deployer = createWalletClient({ account: TOKEN_DEPLOYER, transport: http(URL_) });
    const hash = await deployer.sendTransaction({ chain: null, data: `${artifact.bytecode}${args.slice(2)}` as VHex, gas: 3_000_000n });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    return getAddress(receipt.contractAddress!) as Address;
  }

  async function sessionKey() {
    const key = await keys.create(USER, CHAIN_ID);
    await rpc.request({ method: 'anvil_setBalance', params: [key.address, '0xDE0B6B3A7640000'] }); // 1 ETH gas money
    return key;
  }

  function nativeRequest(session: Address, over: Partial<GrantRequest> = {}): GrantRequest {
    return {
      chainId: CHAIN_ID,
      account: USER,
      sessionAccount: session,
      asset: { kind: 'native' },
      periodAmount: parseEther('0.05'),
      periodSeconds: WEEK,
      startTime: now,
      expiry: now + 10 * DAY,
      payees: [PRIYA, RAHUL],
      ...over,
    };
  }

  /** Caveats in the order and shape MetaMask's permission Snap uses for a native periodic grant. */
  function nativeCaveats(req: GrantRequest, payees = req.payees) {
    const caveats = [
      { enforcer: FW.enforcers.ExactCalldataEnforcer, terms: '0x', args: '0x' },
      {
        enforcer: FW.enforcers.NativeTokenPeriodTransferEnforcer,
        terms: encodePacked(['uint256', 'uint256', 'uint256'], [req.periodAmount, BigInt(req.periodSeconds), BigInt(req.startTime)]),
        args: '0x',
      },
      { enforcer: FW.enforcers.TimestampEnforcer, terms: encodePacked(['uint128', 'uint128'], [0n, BigInt(req.expiry)]), args: '0x' },
    ];
    if (payees.length > 0) caveats.push({ enforcer: FW.enforcers.AllowedTargetsEnforcer, terms: encodePacked(payees.map(() => 'address'), [...payees]), args: '0x' });
    return caveats as { enforcer: Address; terms: VHex; args: VHex }[];
  }

  function erc20Caveats(req: GrantRequest) {
    if (req.asset.kind !== 'erc20') throw new Error('erc20 request expected');
    const caveats = [
      {
        enforcer: FW.enforcers.ERC20PeriodTransferEnforcer,
        terms: encodePacked(['address', 'uint256', 'uint256', 'uint256'], [req.asset.token, req.periodAmount, BigInt(req.periodSeconds), BigInt(req.startTime)]),
        args: '0x',
      },
      { enforcer: FW.enforcers.TimestampEnforcer, terms: encodePacked(['uint128', 'uint128'], [0n, BigInt(req.expiry)]), args: '0x' },
    ];
    for (const p of req.payees) caveats.push({ enforcer: FW.enforcers.AllowedCalldataEnforcer, terms: encodePacked(['uint256', 'bytes'], [4n, pad(p, { size: 32 })]), args: '0x' });
    return caveats as { enforcer: Address; terms: VHex; args: VHex }[];
  }

  /** The user signs the delegation (EIP-712) through the node, like MetaMask does behind its screen. */
  async function signAsUser(session: Address, caveats: { enforcer: Address; terms: VHex; args: VHex }[], salt = 1n) {
    const delegation = { delegate: session, delegator: USER, authority: ROOT_AUTHORITY as VHex, caveats, salt };
    const typedData = {
      domain: { name: 'DelegationManager', version: '1', chainId: CHAIN_ID, verifyingContract: FW.delegationManager },
      types: {
        EIP712Domain: [
          { name: 'name', type: 'string' },
          { name: 'version', type: 'string' },
          { name: 'chainId', type: 'uint256' },
          { name: 'verifyingContract', type: 'address' },
        ],
        ...SIGNABLE_DELEGATION_TYPED_DATA,
      },
      primaryType: 'Delegation',
      message: { ...delegation, caveats: caveats.map(({ enforcer, terms }) => ({ enforcer, terms })), salt: salt.toString() },
    };
    const signature = (await rpc.request({ method: 'eth_signTypedData_v4', params: [USER, JSON.stringify(typedData)] })) as VHex;
    return { ...delegation, salt: `0x${salt.toString(16)}` as VHex, signature };
  }

  /** A wallet answer in the shape `wallet_requestExecutionPermissions` returns, checked like a real one. */
  async function grantFor(req: GrantRequest, caveats = req.asset.kind === 'native' ? nativeCaveats(req) : erc20Caveats(req), salt = 1n): Promise<Grant> {
    const signed = await signAsUser(req.sessionAccount, caveats, salt);
    const answer = parsePermissionResponse({
      chainId: `0x${CHAIN_ID.toString(16)}`,
      from: USER,
      to: req.sessionAccount,
      context: encodeDelegations([signed]),
      delegationManager: FW.delegationManager,
    });
    const verified = verifyGrant(req, answer, FW);
    if (!verified.ok) throw new Error(verified.problems.join(' | '));
    return verified.grant;
  }

  const balance = (a: Address) => pub.getBalance({ address: a });

  /* ------------------------------------------------------------------ tests */

  it('the Anvil copy is byte-identical to the pinned Sepolia contracts', async () => {
    const fixture = delegationFixture();
    for (const [address, { codeHash }] of Object.entries(fixture.contracts)) {
      expect(FW.codeHashes[address.toLowerCase()]).toBe(codeHash);
      expect(keccak256((await pub.getCode({ address: address as VHex }))!)).toBe(codeHash);
    }
    expect(await redeemer.codeMismatches([FW.delegationManager, FW.statelessDelegator, ...Object.values(FW.enforcers)])).toEqual([]);
  });

  it('pays a listed recipient within the weekly limit, and the chain reports what is left', async () => {
    const key = await sessionKey();
    const grant = await grantFor(nativeRequest(key.address));
    const before = await redeemer.state(grant);
    expect(before).toMatchObject({ revoked: false, paused: false, accountUpgraded: true, available: parseEther('0.05'), codeMismatches: [] });

    const [p0, u0] = await Promise.all([balance(PRIYA), balance(USER)]);
    const outcome = await redeemer.redeem(key.signer, grant, nativeTransferExecution(PRIYA, parseEther('0.03')));
    expect(outcome.status).toBe('confirmed');
    expect((await balance(PRIYA)) - p0).toBe(parseEther('0.03'));
    expect(u0 - (await balance(USER))).toBe(parseEther('0.03')); // the user pays no gas; the session key does
    expect((await redeemer.state(grant)).available).toBe(parseEther('0.02'));
  });

  it('refuses a second payment that would go over the weekly limit, before anything is sent', async () => {
    const key = await sessionKey();
    const grant = await grantFor(nativeRequest(key.address));
    expect((await redeemer.redeem(key.signer, grant, nativeTransferExecution(PRIYA, parseEther('0.03')))).status).toBe('confirmed');
    const nonce = await pub.getTransactionCount({ address: key.address });
    const outcome = await redeemer.redeem(key.signer, grant, nativeTransferExecution(RAHUL, parseEther('0.03')));
    expect(outcome).toEqual({ status: 'refused', reason: expect.stringContaining('transfer-amount-exceeded') });
    expect(await pub.getTransactionCount({ address: key.address })).toBe(nonce); // simulated, never sent
    expect((await redeemer.redeem(key.signer, grant, nativeTransferExecution(RAHUL, parseEther('0.02')))).status).toBe('confirmed');
  });

  it('refuses a recipient that is not in the permission (an injected address within the limit)', async () => {
    const key = await sessionKey();
    const grant = await grantFor(nativeRequest(key.address));
    const outcome = await redeemer.redeem(key.signer, grant, nativeTransferExecution(MALLORY, parseEther('0.001')));
    expect(outcome).toEqual({ status: 'refused', reason: expect.stringContaining('AllowedTargetsEnforcer:target-address-not-allowed') });
  });

  it('refuses a contract call under an ETH permission (no token transfers, approvals or swaps)', async () => {
    const key = await sessionKey();
    // The token contract is the one named recipient, so the recipient rule lets the call through and only the
    // empty-calldata rule stands in the way. (A permission with no recipient is refused by verifyGrant.)
    const grant = await grantFor(nativeRequest(key.address, { payees: [token] }));
    const outcome = await redeemer.redeem(key.signer, grant, erc20TransferExecution(token, MALLORY, 1n));
    expect(outcome).toEqual({ status: 'refused', reason: expect.stringContaining('ExactCalldataEnforcer:invalid-calldata') });
  });

  it('refuses the permission when another key tries to use it', async () => {
    const key = await sessionKey();
    const grant = await grantFor(nativeRequest(key.address));
    const thief = privateKeyToAccount(generatePrivateKey());
    await rpc.request({ method: 'anvil_setBalance', params: [thief.address, '0xDE0B6B3A7640000'] });
    expect(await redeemer.redeem(thief, grant, nativeTransferExecution(PRIYA, 1n))).toEqual({ status: 'refused', reason: 'InvalidDelegate' });
  });

  it('gives the full limit again in the next period, and nothing after the end date', async () => {
    const key = await sessionKey();
    const grant = await grantFor(nativeRequest(key.address));
    expect((await redeemer.redeem(key.signer, grant, nativeTransferExecution(PRIYA, parseEther('0.05')))).status).toBe('confirmed');
    await rpc.request({ method: 'evm_increaseTime', params: [WEEK] });
    await rpc.request({ method: 'evm_mine' });
    expect((await redeemer.state(grant)).available).toBe(parseEther('0.05'));
    expect((await redeemer.redeem(key.signer, grant, nativeTransferExecution(PRIYA, parseEther('0.01')))).status).toBe('confirmed');
    // Day 11: still week two (0.04 left), but past the 10-day end date.
    await rpc.request({ method: 'evm_increaseTime', params: [4 * DAY] });
    await rpc.request({ method: 'evm_mine' });
    expect(await redeemer.redeem(key.signer, grant, nativeTransferExecution(PRIYA, 1n))).toEqual({ status: 'refused', reason: expect.stringContaining('TimestampEnforcer:expired-delegation') });
  });

  it('the user revokes from their own wallet with one plain transaction (no app needed)', async () => {
    const key = await sessionKey();
    const grant = await grantFor(nativeRequest(key.address));
    const [delegation] = parsePermissionResponse({ chainId: '0x7a69', from: USER, to: key.address, context: grant.context, delegationManager: FW.delegationManager }).delegations;
    const hash = await userWallet.sendTransaction({ chain: null, to: FW.delegationManager as VHex, data: disableDelegationCalldata(delegation!) });
    expect((await pub.waitForTransactionReceipt({ hash })).status).toBe('success');
    expect((await redeemer.state(grant)).revoked).toBe(true);
    expect(await redeemer.redeem(key.signer, grant, nativeTransferExecution(PRIYA, 1n))).toEqual({ status: 'refused', reason: 'CannotUseADisabledDelegation' });
  });

  describe('open claim link (anyone may claim, only to the payee)', () => {
    /** A stranger with their own ETH claims with the link's context: simulated first, like the page does. */
    async function claimAs(context: VHex, execution: Execution) {
      const stranger = privateKeyToAccount(generatePrivateKey());
      await rpc.request({ method: 'anvil_setBalance', params: [stranger.address, '0xDE0B6B3A7640000'] });
      const data = redeemCalldata(context, execution);
      try {
        await pub.call({ account: stranger.address, to: FW.delegationManager as VHex, data });
      } catch (err) {
        return { status: 'refused' as const, reason: revertReason(err), stranger };
      }
      const hash = await createWalletClient({ account: stranger, transport: http(URL_) }).sendTransaction({ chain: null, to: FW.delegationManager as VHex, data });
      return { status: (await pub.waitForTransactionReceipt({ hash })).status, stranger };
    }

    it('a stranger claims and pays the gas; the payee gets the money', async () => {
      const key = await sessionKey();
      const grant = await grantFor(nativeRequest(key.address, { payees: [PRIYA] }));
      const open = await openClaimContext(key.signer, grant.context, FW.delegationManager as Address, CHAIN_ID);
      const [p0, u0, k0] = await Promise.all([balance(PRIYA), balance(USER), balance(key.address)]);
      const outcome = await claimAs(open, nativeTransferExecution(PRIYA, parseEther('0.03')));
      expect(outcome.status).toBe('success');
      expect((await balance(PRIYA)) - p0).toBe(parseEther('0.03'));
      expect(u0 - (await balance(USER))).toBe(parseEther('0.03'));
      expect(await balance(key.address)).toBe(k0); // the app key paid nothing
      expect(await balance(outcome.stranger.address)).toBeLessThan(parseEther('1'));
    });

    it('refuses another recipient, more than the limit, and anything after a revoke', async () => {
      const key = await sessionKey();
      const grant = await grantFor(nativeRequest(key.address, { payees: [PRIYA] }));
      const open = await openClaimContext(key.signer, grant.context, FW.delegationManager as Address, CHAIN_ID);
      expect(await claimAs(open, nativeTransferExecution(MALLORY, 1n))).toMatchObject({ status: 'refused', reason: expect.stringContaining('target-address-not-allowed') });
      // The link and Pay now share one limit.
      expect((await redeemer.redeem(key.signer, grant, nativeTransferExecution(PRIYA, parseEther('0.04')))).status).toBe('confirmed');
      expect(await claimAs(open, nativeTransferExecution(PRIYA, parseEther('0.02')))).toMatchObject({ status: 'refused', reason: expect.stringContaining('transfer-amount-exceeded') });
      const [delegation] = parsePermissionResponse({ chainId: '0x7a69', from: USER, to: key.address, context: grant.context, delegationManager: FW.delegationManager }).delegations;
      const hash = await userWallet.sendTransaction({ chain: null, to: FW.delegationManager as VHex, data: disableDelegationCalldata(delegation!) });
      expect((await pub.waitForTransactionReceipt({ hash })).status).toBe('success');
      expect(await claimAs(open, nativeTransferExecution(PRIYA, 1n))).toMatchObject({ status: 'refused', reason: 'CannotUseADisabledDelegation' });
    });

    it('only the key the permission names can open it', async () => {
      const key = await sessionKey();
      const grant = await grantFor(nativeRequest(key.address, { payees: [PRIYA] }));
      await expect(openClaimContext(privateKeyToAccount(generatePrivateKey()), grant.context, FW.delegationManager as Address, CHAIN_ID)).rejects.toThrow();
    });
  });

  it('a second permission with new terms adds to the first; re-signing the same terms does not', async () => {
    const key = await sessionKey();
    const req = nativeRequest(key.address);
    const first = await grantFor(req);
    const same = await grantFor(req);
    expect(same.delegationHash).toBe(first.delegationHash);
    const second = await grantFor(req, nativeCaveats(req), 2n);
    expect(second.delegationHash).not.toBe(first.delegationHash);
    expect((await redeemer.redeem(key.signer, first, nativeTransferExecution(PRIYA, parseEther('0.05')))).status).toBe('confirmed');
    expect((await redeemer.redeem(key.signer, same, nativeTransferExecution(PRIYA, 1n))).status).toBe('refused');
    expect((await redeemer.redeem(key.signer, second, nativeTransferExecution(PRIYA, parseEther('0.05')))).status).toBe('confirmed');
  });

  it('refuses everything when the account was never upgraded (plain EOA)', async () => {
    const key = await sessionKey();
    const grant = await grantFor(nativeRequest(key.address));
    await rpc.request({ method: 'anvil_setCode', params: [USER, '0x'] });
    expect((await redeemer.state(grant)).accountUpgraded).toBe(false);
    expect((await redeemer.redeem(key.signer, grant, nativeTransferExecution(PRIYA, 1n))).status).toBe('refused');
  });

  it('returns the session key\'s leftover gas money to the user', async () => {
    const key = await sessionKey();
    const before = await balance(USER);
    const returned = await redeemer.returnGasMoney(key.signer, USER);
    expect(returned).not.toBeNull();
    expect((await balance(USER)) - before).toBe(returned!.amount);
    expect(await balance(key.address)).toBeLessThan(parseEther('0.001')); // only fee headroom stays behind
  });

  it('notices when a pinned contract no longer has the pinned code', async () => {
    await rpc.request({ method: 'anvil_setCode', params: [FW.enforcers.TimestampEnforcer, '0x6000'] });
    expect(await redeemer.codeMismatches([FW.enforcers.TimestampEnforcer])).toEqual([FW.enforcers.TimestampEnforcer]);
  });

  describe('access controller in automatic mode (no fakes)', () => {
    async function automaticSetup() {
      const key = await sessionKey();
      const request = nativeRequest(key.address);
      const saved: SavedGrant[] = [{ grant: await grantFor(request), request }];
      const intent = createIntentLayerV12();
      const guard = new ConversationGuard();
      const controller = new AccessController({
        wallet: new Eip1193Wallet(rpc, { id: 'anvil-unlocked' }),
        network: { ...NETWORKS.anvil, rpcUrl: URL_ },
        policy: { allowedChainIds: [CHAIN_ID], maxNativeTransferWei: parseEther('1'), requireApproval: true },
        addressBook: new AddressBook([{ name: 'Priya', address: PRIYA }, { name: 'Mallory', address: MALLORY }]),
        intentLayer: intent,
        // Anvil's clock runs ahead after other tests moved it; use the chain's time, as a real chain's matches the wall clock.
        now: () => now * 1000 + 1000,
        automation: {
          executor: new DelegationAutomaticExecutor({ redeemer, keys, saved: () => saved, framework: FW, now: () => now * 1000 + 1000 }),
          policy: () => ({ ...DEFAULT_AUTOMATION_POLICY, enabled: true }),
          guard,
          // No "Don't send" wait: nobody is there to press it, and 10 s per payment outlasts the test timeout.
          cancelWindowMs: 0,
        },
      });
      let turn = 0;
      // The user types `text`, then the (untrusted) model proposes `args`.
      const ask = (text: string, args: object) => {
        intent.observeUserMessage(`t${++turn}`, text);
        return controller.proposeTransfer(args);
      };
      return { controller, ask, guard, saved };
    }

    it('pays a chat request automatically through the real permission and session key', async () => {
      const { controller, ask } = await automaticSetup();
      const out = await ask('send 0.01 ETH to Priya', { recipient: 'Priya', amountEth: '0.01' });
      expect(out.status).toBe('auto_authorised');
      if (out.status !== 'auto_authorised') return;
      const p0 = await balance(PRIYA);
      const done = await controller.executeAutomatic(out.review.proposalId);
      expect(done.state).toBe('confirmed');
      expect((await balance(PRIYA)) - p0).toBe(parseEther('0.01'));
      expect(done.receipt?.status).toBe('success');
    });

    it('pays two automatic payments in ONE session-key transaction through the real contracts, and measures the gas', async () => {
      const start = (await rpc.request({ method: 'evm_snapshot' })) as string;
      const { controller, ask } = await automaticSetup();
      const a = await ask('send 0.01 ETH to Priya', { recipient: 'Priya', amountEth: '0.01' });
      const b = await ask('send 0.02 ETH to Priya', { recipient: 'Priya', amountEth: '0.02' });
      if (a.status !== 'auto_authorised' || b.status !== 'auto_authorised') throw new Error(`${a.status} ${b.status}`);
      const p0 = await balance(PRIYA);
      const results = await controller.executeAutomaticGroup([a.review.proposalId, b.review.proposalId]);
      expect(results.map((r) => r.state)).toEqual(['confirmed', 'confirmed']);
      expect(results[0]!.txHash).toBe(results[1]!.txHash);
      expect((await balance(PRIYA)) - p0).toBe(parseEther('0.03'));
      const together = BigInt(results[0]!.receipt!.gasUsed);

      // The same two payments one at a time, from the same starting chain state.
      await rpc.request({ method: 'evm_revert', params: [start] });
      const again = await automaticSetup();
      let separate = 0n;
      for (const [text, amountEth] of [['send 0.01 ETH to Priya', '0.01'], ['send 0.02 ETH to Priya', '0.02']] as const) {
        const out = await again.ask(text, { recipient: 'Priya', amountEth });
        if (out.status !== 'auto_authorised') throw new Error(out.status);
        separate += BigInt((await again.controller.executeAutomatic(out.review.proposalId)).receipt!.gasUsed);
      }
      console.info(`[automatic gas] two payments in one transaction: ${together} gas; the same two one at a time: ${separate} gas`);
      expect(together).toBeLessThan(separate);
    });

    it('two automatic payments that together go over the weekly limit: the contracts refuse the pair, the first is still paid', async () => {
      const { controller, ask } = await automaticSetup();
      const a = await ask('send 0.03 ETH to Priya', { recipient: 'Priya', amountEth: '0.03' });
      if (a.status !== 'auto_authorised') throw new Error(a.status);
      // The second is proposed while the first is not yet counted on chain; the app counts it as pending,
      // so the second becomes a card at once.
      const b = await ask('send 0.025 ETH to Priya', { recipient: 'Priya', amountEth: '0.025' });
      expect(b.status).toBe('awaiting_user_approval');
      if (b.status === 'awaiting_user_approval') expect(b.review.execution?.reasons.join(' ')).toContain("period's limit");
      const p0 = await balance(PRIYA);
      const results = await controller.executeAutomaticGroup([a.review.proposalId]);
      expect(results[0]!.state).toBe('confirmed');
      expect((await balance(PRIYA)) - p0).toBe(parseEther('0.03'));
    });

    it('with two permissions, picks the one that names the recipient', async () => {
      const { controller, ask, saved } = await automaticSetup();
      // A second ETH permission, for Mallory only, saved first so a naive lookup would pick it.
      const mallory = { ...saved[0]!.request, payees: [MALLORY] };
      saved.unshift({ grant: await grantFor(mallory, nativeCaveats(mallory), 7n), request: mallory });
      const toPriya = await ask('send 0.01 ETH to Priya', { recipient: 'Priya', amountEth: '0.01' });
      expect(toPriya.status).toBe('auto_authorised');
      const toMallory = await ask('send 0.02 ETH to Mallory', { recipient: 'Mallory', amountEth: '0.02' });
      expect(toMallory.status).toBe('auto_authorised');
      if (toPriya.status !== 'auto_authorised' || toMallory.status !== 'auto_authorised') return;
      const [m0, p0] = [await balance(MALLORY), await balance(PRIYA)];
      expect((await controller.executeAutomatic(toPriya.review.proposalId)).state).toBe('confirmed');
      expect((await controller.executeAutomatic(toMallory.review.proposalId)).state).toBe('confirmed');
      expect((await balance(PRIYA)) - p0).toBe(parseEther('0.01'));
      expect((await balance(MALLORY)) - m0).toBe(parseEther('0.02'));
    });

    it('over the weekly limit, a contact outside the permission, or a revoked permission: a normal card, nothing paid', async () => {
      const { controller, ask, saved } = await automaticSetup();
      const over = await ask('send 0.06 ETH to Priya', { recipient: 'Priya', amountEth: '0.06' });
      expect(over.status).toBe('awaiting_user_approval');
      const outside = await ask('send 0.01 ETH to Mallory', { recipient: 'Mallory', amountEth: '0.01' });
      expect(outside.status).toBe('awaiting_user_approval');
      if (outside.status === 'awaiting_user_approval') expect(outside.review.execution?.reasons.join(' ')).toContain('not named in the permission');

      const ok = await ask('send 0.02 ETH to Priya', { recipient: 'Priya', amountEth: '0.02' });
      if (ok.status !== 'auto_authorised') throw new Error(ok.status);
      // The user revokes from their wallet before the page pays.
      const [delegation] = parsePermissionResponse({ chainId: '0x7a69', from: USER, to: saved[0]!.request.sessionAccount, context: saved[0]!.grant.context, delegationManager: FW.delegationManager }).delegations;
      await pub.waitForTransactionReceipt({ hash: await userWallet.sendTransaction({ chain: null, to: FW.delegationManager as VHex, data: disableDelegationCalldata(delegation!) }) });
      const p0 = await balance(PRIYA);
      const after = await controller.executeAutomatic(ok.review.proposalId);
      expect(after.state).toBe('awaiting_user_approval');
      expect(after.execution?.reasons.join(' ')).toContain('revoked');
      expect(await balance(PRIYA)).toBe(p0);
    });
  });

  describe('ERC-20 permission (one recipient, as MetaMask allows)', () => {
    function tokenRequest(session: Address): GrantRequest {
      return { ...nativeRequest(session), asset: { kind: 'erc20', token }, periodAmount: 100n * 10n ** 6n, payees: [PRIYA] };
    }

    it('pays within the limit, refuses over it, refuses another recipient and refuses approve()', async () => {
      const key = await sessionKey();
      const grant = await grantFor(tokenRequest(key.address));
      expect((await redeemer.state(grant)).available).toBe(100n * 10n ** 6n);
      const p0 = await redeemer.tokenBalance(token, PRIYA);
      expect((await redeemer.redeem(key.signer, grant, erc20TransferExecution(token, PRIYA, 60n * 10n ** 6n))).status).toBe('confirmed');
      expect((await redeemer.tokenBalance(token, PRIYA)) - p0).toBe(60n * 10n ** 6n);
      expect(await redeemer.redeem(key.signer, grant, erc20TransferExecution(token, PRIYA, 50n * 10n ** 6n))).toEqual({
        status: 'refused',
        reason: expect.stringContaining('ERC20PeriodTransferEnforcer:transfer-amount-exceeded'),
      });
      expect(await redeemer.redeem(key.signer, grant, erc20TransferExecution(token, MALLORY, 1n))).toEqual({
        status: 'refused',
        reason: expect.stringContaining('AllowedCalldataEnforcer:invalid-calldata'),
      });
      const approve = { target: token, value: 0n, callData: `0x095ea7b3${pad(MALLORY, { size: 32 }).slice(2)}${pad('0x01', { size: 32 }).slice(2)}` as Hex };
      expect(await redeemer.redeem(key.signer, grant, approve)).toEqual({ status: 'refused', reason: expect.stringContaining('ERC20PeriodTransferEnforcer:invalid-method') });
    });
  });
});
