import { AbiCoder, dataSlice, getAddress } from 'ethers';
import { ERC20_SELECTORS } from '../../packages/core/tokens/erc20.js';

/**
 * Test-only fake ERC-20 for `MockEip1193Provider.contracts`. Answers the read calls the access
 * layer uses; any other selector reverts. Holds no keys and moves no value.
 */
export function mockErc20(options: {
  name: string;
  symbol: string;
  decimals: number;
  balances: Record<string, bigint>;
  /** allowances[owner][spender] */
  allowances?: Record<string, Record<string, bigint>>;
}): (data: string) => string {
  const coder = AbiCoder.defaultAbiCoder();
  const balances = new Map(Object.entries(options.balances).map(([k, v]) => [getAddress(k), v]));
  return (data) => {
    const selector = data.slice(0, 10).toLowerCase();
    switch (selector) {
      case ERC20_SELECTORS.balanceOf: {
        const [owner] = coder.decode(['address'], dataSlice(data, 4)) as unknown as [string];
        return coder.encode(['uint256'], [balances.get(getAddress(owner)) ?? 0n]);
      }
      case ERC20_SELECTORS.allowance: {
        const [owner, spender] = coder.decode(
          ['address', 'address'],
          dataSlice(data, 4),
        ) as unknown as [string, string];
        const byOwner =
          Object.entries(options.allowances ?? {}).find(
            ([k]) => getAddress(k) === getAddress(owner),
          )?.[1] ?? {};
        const value =
          Object.entries(byOwner).find(([k]) => getAddress(k) === getAddress(spender))?.[1] ?? 0n;
        return coder.encode(['uint256'], [value]);
      }
      case ERC20_SELECTORS.decimals:
        return coder.encode(['uint8'], [options.decimals]);
      case ERC20_SELECTORS.symbol:
        return coder.encode(['string'], [options.symbol]);
      case ERC20_SELECTORS.name:
        return coder.encode(['string'], [options.name]);
      default:
        throw new Error('unsupported selector');
    }
  };
}
