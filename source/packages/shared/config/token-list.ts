/**
 * User/app-configured ERC-20 token list for one network. This is the only trusted source of a
 * token's symbol, name, decimals and transfer cap. Symbols and names read from an arbitrary
 * contract are attacker-controlled and are never treated as trusted.
 */
export interface TokenListEntry {
  /** The app's own label for the token. Unique in the list; it need not equal the contract's symbol. */
  readonly symbol: string;
  readonly address: string;
  readonly decimals: number;
  readonly name?: string;
  /** Largest amount one transfer may move, as a decimal string in whole tokens (e.g. "1000"). Required. */
  readonly maxTransfer: string;
}
