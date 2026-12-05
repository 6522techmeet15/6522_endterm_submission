// No imports: scripts run this file with plain `node --experimental-strip-types` (fetch-delegation-code.ts).
/**
 * TRUSTED MetaMask Delegation Framework v1.3.0 contracts, owned by the app (never by model output).
 * Automatic (pre-authorised) payments are redeemed only through the DelegationManager named here,
 * and a permission is accepted only when every restriction in it uses an enforcer named here.
 *
 * Addresses are MetaMask's deterministic deployment (CREATE2 salt "GATOR"), the same on every
 * chain. Code hashes are keccak256(eth_getCode) read from Sepolia on 2026-11-14 (block ~12134300);
 * these contracts are not proxies, so the hashes never change. The enforcers' code is the same on every
 * chain. DelegationManager's and the delegator's code hold two values set at deployment, the chain ID and
 * their EIP-712 domain separator, so their hashes are per chain (`chainCodeHashes`). The Ethereum
 * mainnet ones were read on 2026-11-29 (block ~26520534): the code differs from Sepolia's only in those two
 * values (chain ID 1, and the domain separator for name "DelegationManager" or "EIP7702StatelessDeleGator",
 * version "1", chain 1). On Anvil, `pnpm deploy:delegation` copies Sepolia's runtime code to the same
 * addresses, so Anvil uses Sepolia's hashes.
 *
 * Admin powers: DelegationManager is Ownable2Step + Pausable. Its owner, a
 * single-key account (0xB0403B32f54d0Bd752113f4009e8B534C6669f44 on Sepolia and mainnet), can
 * pause every redemption. It cannot spend, widen or upgrade anything. The enforcers and the
 * EIP-7702 delegator have no owner.
 */
export interface DelegationFrameworkConfig {
  readonly version: '1.3.0';
  readonly delegationManager: string;
  /** EIP7702StatelessDeleGator: the code MetaMask's "smart account" upgrade points an account to. */
  readonly statelessDelegator: string;
  readonly enforcers: Readonly<Record<EnforcerName, string>>;
  /** keccak256 of the runtime code at each address above on this chain (lower-case address keys). */
  readonly codeHashes: Readonly<Record<string, string>>;
}

/** One pinned version: the enforcers' hashes (the same on every chain) and the chain-bound ones per chain ID. */
export interface DelegationFrameworkPins extends Omit<DelegationFrameworkConfig, 'codeHashes'> {
  readonly enforcerCodeHashes: Readonly<Record<string, string>>;
  /** Per chain ID: keccak256 of DelegationManager's and the delegator's code there (lower-case address keys). */
  readonly chainCodeHashes: Readonly<Record<number, Readonly<Record<string, string>>>>;
}

export type EnforcerName =
  | 'NativeTokenPeriodTransferEnforcer'
  | 'ERC20PeriodTransferEnforcer'
  | 'AllowedTargetsEnforcer'
  | 'AllowedCalldataEnforcer'
  | 'ExactCalldataEnforcer'
  | 'TimestampEnforcer'
  | 'ValueLteEnforcer'
  | 'RedeemerEnforcer'
  | 'LimitedCallsEnforcer'
  | 'NonceEnforcer'
  | 'AllowedMethodsEnforcer'
  | 'ERC20TransferAmountEnforcer'
  | 'NativeTokenTransferAmountEnforcer';

export const DELEGATION_FRAMEWORK_V1_3_0: DelegationFrameworkPins = Object.freeze({
  version: '1.3.0',
  delegationManager: '0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3',
  statelessDelegator: '0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B',
  enforcers: Object.freeze({
    NativeTokenPeriodTransferEnforcer: '0x9BC0FAf4Aca5AE429F4c06aEEaC517520CB16BD9',
    ERC20PeriodTransferEnforcer: '0x474e3Ae7E169e940607cC624Da8A15Eb120139aB',
    AllowedTargetsEnforcer: '0x7F20f61b1f09b08D970938F6fa563634d65c4EeB',
    AllowedCalldataEnforcer: '0xc2b0d624c1c4319760C96503BA27C347F3260f55',
    ExactCalldataEnforcer: '0x99F2e9bF15ce5eC84685604836F71aB835DBBdED',
    TimestampEnforcer: '0x1046bb45C8d673d4ea75321280DB34899413c069',
    ValueLteEnforcer: '0x92Bf12322527cAA612fd31a0e810472BBB106A8F',
    RedeemerEnforcer: '0xE144b0b2618071B4E56f746313528a669c7E65c5',
    LimitedCallsEnforcer: '0x04658B29F6b82ed55274221a06Fc97D318E25416',
    NonceEnforcer: '0xDE4f2FAC4B3D87A1d9953Ca5FC09FCa7F366254f',
    AllowedMethodsEnforcer: '0x2c21fD0Cb9DC8445CB3fb0DC5E7Bb0Aca01842B5',
    ERC20TransferAmountEnforcer: '0xf100b0819427117EcF76Ed94B358B1A5b5C6D2Fc',
    NativeTokenTransferAmountEnforcer: '0xF71af580b9c3078fbc2BBF16FbB8EEd82b330320',
  }),
  enforcerCodeHashes: Object.freeze({
    '0x9bc0faf4aca5ae429f4c06aeeac517520cb16bd9': '0xa7154b218ef65120a6573b9785074631478a2c08e0a9efd9a8f6e103fc84bb0f',
    '0x474e3ae7e169e940607cc624da8a15eb120139ab': '0xd9a721435a13aaa562f7e6c7f7d062170a725ffdb7dd7c1e30798194ee9e186c',
    '0x7f20f61b1f09b08d970938f6fa563634d65c4eeb': '0x70e128c26997cf42e91e128d24465d23f86e569fec044d304cefc93044f46600',
    '0xc2b0d624c1c4319760c96503ba27c347f3260f55': '0x26a87ea53c698e47fbea2566d50d18964062d0c74bd0baebc60316393461bf84',
    '0x99f2e9bf15ce5ec84685604836f71ab835dbbded': '0x22eef3e73397f97581331630b2783433d7290d6af7cea46214762283c2c15ab2',
    '0x1046bb45c8d673d4ea75321280db34899413c069': '0x1da353833766081398664c131a50988f6f7190d6a1a974f497607b974705900c',
    '0x92bf12322527caa612fd31a0e810472bbb106a8f': '0x825495cede463ecea97c3c6c2bee85d5a4645906e1f0498a9432b39f43cfad19',
    '0xe144b0b2618071b4e56f746313528a669c7e65c5': '0x0acea3889e6bab48774ee99ed9ada1b91875bde5a15976330063e91998e84228',
    '0x04658b29f6b82ed55274221a06fc97d318e25416': '0x3a07a1b31d8f8f29cde4260f88fc5011e003e4bdbd519c8274fc7092d2356468',
    '0xde4f2fac4b3d87a1d9953ca5fc09fca7f366254f': '0x7bbb80e3cd46e4a1cee4c2cbf712f6de0aa06f9bce616c39e1358210ee023ad8',
    '0x2c21fd0cb9dc8445cb3fb0dc5e7bb0aca01842b5': '0xe249051b4b4239edfbefe4b8c6cae88c4bb5316b4abadc2c8c2519a022be215a',
    '0xf100b0819427117ecf76ed94b358b1a5b5c6d2fc': '0xa9104d82ccfcdb251f90da0f1b49f36432d574925f72ed4cb97bec5b3a94cd54',
    '0xf71af580b9c3078fbc2bbf16fbb8eed82b330320': '0x85eecf45ca587f7c630d2a4b037bfd89790ca1c80787264f27cf20f506f7ee47',
  }),
  chainCodeHashes: Object.freeze({
    // Sepolia
    11155111: Object.freeze({
      '0xdb9b1e94b5b69df7e401ddbede43491141047db3': '0x49c7f94924ffb53300b7e8ee613814d5ba587fd886177f1e72b3203bf17da673',
      '0x63c0c19a282a1b52b07dd5a65b58948a07dae32b': '0x9270f73d98e7ed6978677bf0550038289efd510e67e700d024502d62510fc1e4',
    }),
    // Ethereum mainnet
    1: Object.freeze({
      '0xdb9b1e94b5b69df7e401ddbede43491141047db3': '0x762a7ccac3fba1fce7751870298c097c0d050451d9b4a1f0935e65dc4078d1d3',
      '0x63c0c19a282a1b52b07dd5a65b58948a07dae32b': '0x0b77e469f5603ed1e9ff0e7ee56238b61a8cf7cb3185b33e53e2eeaad50109ab',
    }),
  }),
});

/** Sepolia's chain ID: whose code `pnpm deploy:delegation` copies to Anvil. */
export const DELEGATION_CODE_SOURCE_CHAIN_ID = 11155111;

/** The pinned version as it is on `chainId`, or null when its chain-bound code was never read there. */
export function delegationFrameworkOn(pins: DelegationFrameworkPins, chainId: number): DelegationFrameworkConfig | null {
  const chainBound = pins.chainCodeHashes[chainId];
  if (!chainBound) return null;
  const { version, delegationManager, statelessDelegator, enforcers } = pins;
  return Object.freeze({ version, delegationManager, statelessDelegator, enforcers, codeHashes: Object.freeze({ ...pins.enforcerCodeHashes, ...chainBound }) });
}

/** EIP-7702 delegation designator for an account whose code points at `implementation`. */
export function delegationDesignator(implementation: string): string {
  return `0xef0100${implementation.slice(2).toLowerCase()}`;
}
