import { formatEther, formatUnits } from 'ethers';
import type { Address, Hex, TransactionWallet } from '../wallet/types.js';
import { DEFAULT_LOG_SCAN_BLOCKS, type NetworkConfig } from '../../shared/config/networks.js';
import { AccessLayerError, toErrorInfo, type ErrorInfo } from '../../shared/errors/errors.js';
import { checksumOrNull, type AddressBook } from '../permissions/address-book.js';
import { DELEGATION_FRAMEWORK } from '../../shared/config/delegation.js';
import { sameAddress } from '../wallet/address.js';
import type { ListedToken, TokenRegistry } from '../permissions/token-registry.js';
import {
  addressTopic,
  decodeDecimals,
  decodeTokenText,
  decodeUint256,
  encodeAllowance,
  encodeBalanceOf,
  encodeDecimals,
  encodeName,
  encodeSymbol,
  ERC20_APPROVAL_TOPIC,
  sanitizeUntrustedText,
  topicToAddress,
  UNLIMITED_ALLOWANCE_THRESHOLD,
} from '../tokens/erc20.js';
import { readNodeHistory, type NodeHistoryQuery } from './node-history.js';

/**
 * Read-only queries the agent may run. Everything goes through the user's own wallet/RPC
 * connection; there is no indexer or other third-party service. Nothing here signs or sends.
 * Contract output (token names, logs) is untrusted and is validated or sanitised before use.
 */

/**
 * ERC-20 metadata. `symbol`/`name` are set only for tokens on the trusted list. For unlisted
 * contracts they are null and the contract's own (sanitised, attacker-controlled) text is in the
 * `untrusted*` fields.
 */
export interface TokenInfo {
  readonly address: Address;
  readonly listed: boolean;
  readonly symbol: string | null;
  readonly name: string | null;
  readonly decimals: number;
  readonly untrustedSymbol?: string;
  readonly untrustedName?: string;
  readonly warning?: string;
}

export interface TokenBalanceEntry {
  readonly token: TokenInfo;
  /** Integer amount in the token's smallest unit. */
  readonly balanceRaw: string;
  /** `balanceRaw` formatted with `token.decimals`. */
  readonly balance: string;
}

export interface BalancesResult {
  readonly owner: Address;
  readonly ownerName?: string;
  readonly network: string;
  readonly chainId: number;
  /** Native ETH; omitted when one specific token was asked for. */
  readonly eth?: { readonly balanceWei: string; readonly balance: string };
  /** Listed tokens (or the one requested). A token that cannot be read has `error` instead of a balance. */
  readonly tokens: readonly (
    | TokenBalanceEntry
    | { readonly symbol: string; readonly address: Address; readonly error: ErrorInfo }
  )[];
}

/** What sits at an address: a plain account, an EIP-7702 delegated account, or a contract. */
export type AccountType = 'eoa' | 'eip7702_delegated' | 'contract';

export interface AccountCodeInfo {
  readonly accountType: AccountType;
  readonly delegatedTo?: Address;
}

export interface AllowanceEntry {
  readonly token: {
    readonly address: Address;
    readonly symbol: string | null;
    readonly listed: boolean;
  };
  readonly spender: Address;
  readonly spenderName?: string;
  readonly spenderType: AccountType;
  readonly allowanceRaw: string;
  readonly allowance: string;
  readonly unlimited: boolean;
}

export interface AllowancesResult {
  readonly owner: Address;
  readonly network: string;
  readonly scannedFromBlock: string;
  readonly scannedToBlock: string;
  /** True when the scan started at block 0, so no older approval can be missing. */
  readonly complete: boolean;
  readonly allowances: readonly AllowanceEntry[];
  readonly errors: readonly { readonly token: Address; readonly error: ErrorInfo }[];
  readonly note: string;
}

export interface AddressCheck {
  readonly address: Address;
  readonly inAddressBook: boolean;
  readonly contactName?: string;
  readonly accountType: AccountType;
  readonly delegatedTo?: Address;
  readonly isListedToken: boolean;
  /** Address-book contacts whose address starts and ends like this one but is different. */
  readonly lookalikeOf: readonly { readonly name: string; readonly address: Address }[];
  /** An EIP-7702 delegate ETHPS knows, by name: not a finding. */
  readonly knownDelegate?: 'MetaMask smart account';
  /** What changes the decision, most serious first. Not being a contact is `inAddressBook`, not a finding. */
  readonly findings: readonly AddressFinding[];
  /** The findings in short words, for the model (addressWarnings). */
  readonly warnings: readonly string[];
}

export type AddressFinding =
  | { readonly code: 'lookalike'; readonly contacts: readonly string[] }
  | { readonly code: 'contract' }
  /** Delegated (EIP-7702) to code ETHPS does not know. */
  | { readonly code: 'delegated'; readonly delegatedTo: Address };

/** The model's words for each finding. */
function addressWarnings(findings: readonly AddressFinding[]): string[] {
  return findings.map((f) => {
    if (f.code === 'lookalike')
      return `Looks like your contact ${f.contacts.join(', ')} but is a different address (an address-poisoning trick): send to it only if the user confirms every character.`;
    if (f.code === 'contract') return 'A contract, not a personal account.';
    return `A smart account (EIP-7702) with code ETHPS does not know, at ${f.delegatedTo}.`;
  });
}

/** EIP-7702 delegation designator: 0xef0100 followed by the 20-byte delegate address. */
export function classifyCode(code: Hex): AccountCodeInfo {
  if (code === '0x') return { accountType: 'eoa' };
  if (/^0xef0100[0-9a-f]{40}$/i.test(code)) {
    return {
      accountType: 'eip7702_delegated',
      delegatedTo: checksumOrNull(`0x${code.slice(8)}`) as Address,
    };
  }
  return { accountType: 'contract' };
}

const MAX_SPENDERS_PER_TOKEN = 25;

export class AccountReader {
  readonly #wallet: TransactionWallet;
  readonly #network: NetworkConfig;
  readonly #addressBook: AddressBook;
  readonly #tokens: TokenRegistry;

  constructor(options: {
    wallet: TransactionWallet;
    network: NetworkConfig;
    addressBook: AddressBook;
    tokens: TokenRegistry;
  }) {
    this.#wallet = options.wallet;
    this.#network = options.network;
    this.#addressBook = options.addressBook;
    this.#tokens = options.tokens;
  }

  async accountCode(address: Address): Promise<AccountCodeInfo> {
    return classifyCode(await this.#wallet.getCode(address));
  }

  /** ETH plus every listed token, or one specific token ("ETH", a listed symbol or a 0x contract). */
  async getBalances(query: { address?: string; token?: string }): Promise<BalancesResult> {
    const { owner, ownerName } = await this.#resolveOwner(query.address);
    await this.#requireExpectedNetwork();
    const base = {
      owner,
      ...(ownerName !== undefined ? { ownerName } : {}),
      network: this.#network.name,
      chainId: this.#network.chainId,
    };
    const eth = async () => {
      const wei = await this.#wallet.getBalance(owner);
      return { balanceWei: wei.toString(), balance: formatEther(wei) };
    };

    if (query.token !== undefined) {
      const t = query.token.trim();
      if (
        t.toUpperCase() === 'ETH' ||
        t.toUpperCase() === this.#network.currencySymbol.toUpperCase()
      ) {
        return { ...base, eth: await eth(), tokens: [] };
      }
      // A specific token: failures are returned as errors so the agent cannot misreport them.
      return { ...base, tokens: [await this.#tokenBalance(this.#resolveToken(t), owner)] };
    }

    const tokens = await Promise.all(
      this.#tokens.list().map(async (listed) => {
        try {
          return await this.#tokenBalance({ listed }, owner);
        } catch (err) {
          return { symbol: listed.symbol, address: listed.address, error: toErrorInfo(err) };
        }
      }),
    );
    return { ...base, eth: await eth(), tokens };
  }

  /**
   * Current non-zero ERC-20 allowances granted by `owner`. Spenders are discovered from Approval
   * events on the user's own RPC; each one is then re-read with `allowance()` so a fake or stale
   * event can never produce a false entry.
   */
  async getTokenAllowances(query: { token?: string; owner?: string }): Promise<AllowancesResult> {
    const { owner } = await this.#resolveOwner(query.owner);
    await this.#requireExpectedNetwork();
    const targets =
      query.token !== undefined
        ? [this.#resolveToken(query.token)]
        : this.#tokens.list().map((listed) => ({ listed }));

    const latest = await this.#wallet.getBlockNumber();
    const configured = this.#network.logScanFromBlock;
    const from =
      configured !== undefined
        ? BigInt(configured)
        : latest > BigInt(DEFAULT_LOG_SCAN_BLOCKS)
          ? latest - BigInt(DEFAULT_LOG_SCAN_BLOCKS)
          : 0n;

    const allowances: AllowanceEntry[] = [];
    const errors: { token: Address; error: ErrorInfo }[] = [];
    for (const target of targets) {
      const address = 'listed' in target ? target.listed.address : target.unlisted;
      try {
        const info = await this.tokenInfo(target);
        const logs = await this.#wallet.getLogs({
          address,
          topics: [ERC20_APPROVAL_TOPIC, addressTopic(owner), null],
          fromBlock: from,
          toBlock: latest,
        });
        const spenders = [
          ...new Set(
            logs
              .map((l) => (l.topics[2] ? topicToAddress(l.topics[2]) : null))
              .filter((a): a is Address => a !== null),
          ),
        ]
          .map((a) => checksumOrNull(a))
          .filter((a): a is Address => a !== null)
          .slice(0, MAX_SPENDERS_PER_TOKEN);
        for (const spender of spenders) {
          const raw = decodeUint256(
            await this.#wallet.call({ to: address, data: encodeAllowance(owner, spender) }),
            'allowance',
          );
          if (raw === 0n) continue;
          const contact = this.#contactFor(spender);
          allowances.push({
            token: {
              address,
              symbol:
                info.symbol ?? (info.untrustedSymbol ? `${info.untrustedSymbol} (unlisted)` : null),
              listed: info.listed,
            },
            spender,
            ...(contact ? { spenderName: contact } : {}),
            spenderType: (await this.accountCode(spender)).accountType,
            allowanceRaw: raw.toString(),
            allowance:
              raw >= UNLIMITED_ALLOWANCE_THRESHOLD ? 'unlimited' : formatUnits(raw, info.decimals),
            unlimited: raw >= UNLIMITED_ALLOWANCE_THRESHOLD,
          });
        }
      } catch (err) {
        errors.push({ token: address, error: toErrorInfo(err) });
      }
    }
    const complete = from === 0n;
    return {
      owner,
      network: this.#network.name,
      scannedFromBlock: from.toString(),
      scannedToBlock: latest.toString(),
      complete,
      allowances,
      errors,
      note: complete
        ? 'Every approval on this chain was scanned. A spender can move up to the allowance without asking again.'
        : `Only the last ${DEFAULT_LOG_SCAN_BLOCKS} blocks were scanned; older approvals may be missing. A spender can move up to the allowance without asking again.`,
    };
  }

  /** get_onchain_history from the wallet's own node, when Etherscan is not set up (#280). */
  async getNodeHistory(query: NodeHistoryQuery): Promise<Record<string, unknown>> {
    await this.#requireExpectedNetwork();
    return readNodeHistory({ wallet: this.#wallet, network: this.#network, tokens: this.#tokens }, query);
  }

  /** Facts about a 0x address that help the user spot poisoned or wrong addresses. */
  async checkAddress(value: string): Promise<AddressCheck> {
    const trimmed = value.trim();
    const address = /^0x/i.test(trimmed) ? checksumOrNull(trimmed) : null;
    if (!address) {
      // error-message-ok: model-facing tool argument error
      throw new AccessLayerError(
        'INVALID_ARGUMENTS',
        'check_address takes a 0x address (40 hex characters, valid EIP-55 checksum if mixed case). Use resolve_recipient for contact names.',
      );
    }
    await this.#requireExpectedNetwork();
    const code = await this.accountCode(address);
    const contactName = this.#contactFor(address);
    const lookalikeOf = this.#addressBook.lookalikes(address);
    const isListedToken = this.#tokens.resolve(address).status === 'listed';
    const pinned = DELEGATION_FRAMEWORK[this.#network.key]?.statelessDelegator;
    const knownDelegate =
      code.delegatedTo !== undefined && pinned !== undefined && sameAddress(code.delegatedTo, pinned);
    const findings: AddressFinding[] = [];
    if (lookalikeOf.length) findings.push({ code: 'lookalike', contacts: lookalikeOf.map((e) => e.name) });
    if (code.accountType === 'contract' && !isListedToken) findings.push({ code: 'contract' });
    if (code.delegatedTo !== undefined && !knownDelegate)
      findings.push({ code: 'delegated', delegatedTo: code.delegatedTo });
    return {
      address,
      inAddressBook: contactName !== undefined,
      ...(contactName !== undefined ? { contactName } : {}),
      ...code,
      ...(knownDelegate ? { knownDelegate: 'MetaMask smart account' as const } : {}),
      isListedToken,
      lookalikeOf,
      findings,
      warnings: addressWarnings(findings),
    };
  }

  /** `balanceOf(owner)` in the token's smallest unit. Throws when the contract does not answer. */
  async tokenBalanceRaw(token: Address, owner: Address): Promise<bigint> {
    return decodeUint256(
      await this.#wallet.call({ to: token, data: encodeBalanceOf(owner) }),
      'balance',
    );
  }

  /* ---------------------------------------------------------------- internals */

  #contactFor(address: Address): string | undefined {
    return this.#addressBook.entries().find((e) => e.address === address)?.name;
  }

  async #resolveOwner(value?: string): Promise<{ owner: Address; ownerName?: string }> {
    const r = value === undefined ? undefined : this.#addressBook.resolve(value);
    if (r?.status === 'resolved')
      return r.name !== undefined ? { owner: r.address, ownerName: r.name } : { owner: r.address };
    // Not given, or a phrase that can only mean the user's own account ("connected account", "me"):
    // small models often write such words into this optional field instead of leaving it out.
    if (value === undefined || isSelfReference(value)) {
      const account = await this.#wallet.getAccount();
      if (!account)
        throw new AccessLayerError('WALLET_NOT_CONNECTED', 'No wallet account is connected. Connect your wallet, then try again.');
      return { owner: account };
    }
    throw new AccessLayerError(
      'INVALID_ARGUMENTS',
      "That is not a valid Ethereum address or a saved contact. Check the address for typos, or use the contact's exact name. For your own connected account, leave it out.",
    );
  }

  async #requireExpectedNetwork(): Promise<void> {
    let chainId: number | null;
    try {
      chainId = await this.#wallet.getChainId();
    } catch {
      chainId = null;
    }
    if (chainId !== this.#network.chainId) {
      throw new AccessLayerError(
        'WRONG_NETWORK',
        `Your wallet is on chain ${chainId ?? 'unknown'}, but this app works on ${this.#network.name} (${this.#network.chainId}). Switch networks in your wallet, then try again.`,
      );
    }
  }

  /** Symbol or address against the trusted list. Unknown symbols are refused, never guessed. */
  #resolveToken(token: string): { listed: ListedToken } | { unlisted: Address } {
    const r = this.#tokens.resolve(token);
    if (r.status === 'invalid_address') {
      throw new AccessLayerError(
        'INVALID_ARGUMENTS',
        'The token is not a valid Ethereum address (wrong length, characters or checksum). Check the token address for typos.',
      );
    }
    if (r.status === 'unknown_symbol') {
      throw new AccessLayerError(
        'INVALID_ARGUMENTS',
        "That token symbol is not on the app's token list. Ask the user for the token contract address.",
        [
          `Listed: ${
            this.#tokens
              .list()
              .map((t) => t.symbol)
              .join(', ') || '(none)'
          }`,
        ],
      );
    }
    return r.status === 'listed' ? { listed: r.token } : { unlisted: r.address };
  }

  async #tokenBalance(
    target: { listed: ListedToken } | { unlisted: Address },
    owner: Address,
  ): Promise<TokenBalanceEntry> {
    const info = await this.tokenInfo(target);
    const raw = decodeUint256(
      await this.#wallet.call({ to: info.address, data: encodeBalanceOf(owner) }),
      'balance',
    );
    return { token: info, balanceRaw: raw.toString(), balance: formatUnits(raw, info.decimals) };
  }

  /**
   * Token metadata for a transfer or a read. A listed token gets its label and decimals from the
   * trusted list, and the contract must report the same decimals. An unlisted contract must
   * answer `decimals()`; its own symbol and name are returned only as sanitised untrusted text.
   */
  async tokenInfo(target: { listed: ListedToken } | { unlisted: Address }): Promise<TokenInfo> {
    if ('listed' in target) {
      const t = target.listed;
      // The trusted list decides how amounts are shown, but a contract that disagrees is refused:
      // a wrong decimals value would misstate amounts by orders of magnitude.
      const onChain = decodeDecimals(
        await this.#wallet.call({ to: t.address, data: encodeDecimals() }),
      );
      if (onChain !== t.decimals) {
        throw new AccessLayerError(
          'TOKEN_CONTRACT_INVALID',
          `The contract at ${t.address} reports different decimals than the trusted token list says for ${t.symbol}, so its amounts cannot be trusted. Do not use this token until the list is fixed.`,
        );
      }
      return {
        address: t.address,
        listed: true,
        symbol: t.symbol,
        name: t.name ?? null,
        decimals: t.decimals,
      };
    }
    const address = target.unlisted;
    const decimals = decodeDecimals(
      await this.#wallet.call({ to: address, data: encodeDecimals() }),
    );
    const [symbol, name] = await Promise.all([
      this.#wallet.call({ to: address, data: encodeSymbol() }).then(decodeTokenText, () => null),
      this.#wallet.call({ to: address, data: encodeName() }).then(decodeTokenText, () => null),
    ]);
    return {
      address,
      listed: false,
      symbol: null,
      name: null,
      decimals,
      ...(symbol !== null ? { untrustedSymbol: sanitizeUntrustedText(symbol) } : {}),
      ...(name !== null ? { untrustedName: sanitizeUntrustedText(name) } : {}),
      warning:
        "This token is not on the app's trusted token list. Its symbol and name come from the contract itself and may imitate another token; identify it by address.",
    };
  }
}

/** Exact phrases (after lower-casing and collapsing spaces) that can only mean the user's own connected account. */
const SELF_REFERENCES = new Set([
  'me',
  'self',
  'myself',
  'mine',
  'my account',
  'my wallet',
  'my address',
  'connected account',
  'connected wallet',
  'connected address',
  'my connected account',
  'my connected wallet',
  'the connected account',
  'the connected wallet',
  'current account',
  'my current account',
]);

/** True for a fixed list of whole phrases; anything longer or different is not guessed at. */
function isSelfReference(value: string): boolean {
  return SELF_REFERENCES.has(value.trim().toLowerCase().replace(/\s+/g, ' '));
}
