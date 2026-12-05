import { AbiCoder, Interface } from "ethers";

/**
 * A fake Chainlink ETH / USD aggregator for tests, to install in `MockEip1193Provider.contracts`.
 * Change `state` to move or age the price. Test-only: the app never uses it.
 */
export interface FakePriceFeedState {
  answer: bigint;
  /** Unix seconds. */
  updatedAt: number;
  roundId: bigint;
  answeredInRound?: bigint;
  decimals: number;
  description: string;
}

const abi = AbiCoder.defaultAbiCoder();
const agg = new Interface([
  "function decimals() view returns (uint8)",
  "function description() view returns (string)",
  "function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)",
]);
const DECIMALS = agg.getFunction("decimals")!.selector;
const DESCRIPTION = agg.getFunction("description")!.selector;
const LATEST = agg.getFunction("latestRoundData")!.selector;

export function fakePriceFeed(init: Partial<FakePriceFeedState> = {}): { state: FakePriceFeedState; contract: (data: string) => string } {
  const state: FakePriceFeedState = {
    answer: 3000_00000000n,
    updatedAt: Math.floor(Date.now() / 1000),
    roundId: 1n,
    decimals: 8,
    description: "ETH / USD",
    ...init,
  };
  const contract = (data: string): string => {
    const sel = data.slice(0, 10);
    if (sel === DECIMALS) return abi.encode(["uint8"], [state.decimals]);
    if (sel === DESCRIPTION) return abi.encode(["string"], [state.description]);
    if (sel === LATEST) {
      return abi.encode(
        ["uint80", "int256", "uint256", "uint256", "uint80"],
        [state.roundId, state.answer, state.updatedAt, state.updatedAt, state.answeredInRound ?? state.roundId],
      );
    }
    throw new Error("unknown function");
  };
  return { state, contract };
}
