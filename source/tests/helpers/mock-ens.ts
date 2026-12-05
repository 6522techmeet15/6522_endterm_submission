import { AbiCoder, Interface, namehash, ZeroAddress } from "ethers";
import type { EnsConfig } from "../../packages/shared/config/ens.js";
import type { MockEip1193Provider } from "./mock-eip1193.js";

/**
 * A test-only ENS: fake registry and resolver addresses and the names they know. The app has no ENS on
 * the local chain (ENS names are paid on Sepolia only), so tests pass `TEST_ENS_CONFIG` to the controller.
 */
export const TEST_ENS = Object.freeze({
  registry: "0x00000000000000000000000000000000000E4500",
  resolver: "0x00000000000000000000000000000000000E45fF",
  names: Object.freeze({
    "alice.eth": "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65",
    "bob.eth": "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc",
    "rahul.eth": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  } as const),
});

/** The controller's `ens` option for the fake registry. */
export const TEST_ENS_CONFIG: EnsConfig = { registry: TEST_ENS.registry };

/**
 * A fake ENS registry and resolver for tests, to install in `MockEip1193Provider.contracts`. Change
 * `state.names` to point a name somewhere else (the check right before sending must notice). Test-only.
 */
export interface FakeEnsState {
  /** Name → address. A name maps to its resolver in the registry; an address of ZeroAddress means none set. */
  names: Record<string, string>;
  /** Names (or parents) that have a resolver in the registry without being in `names`. */
  resolverOnly: string[];
  /** The resolver answers for names under its own (ENSIP-10): looked up through resolve(bytes,bytes). */
  wildcard: boolean;
  /** Subnames only a wildcard resolver knows: no registry entry of their own. */
  subnames: Record<string, string>;
  /** Every resolver call reverts (a resolver that sends the reader off the chain). */
  offchain: boolean;
}

const abi = AbiCoder.defaultAbiCoder();
const registryAbi = new Interface(["function resolver(bytes32 node) view returns (address)"]);
const resolverAbi = new Interface([
  "function supportsInterface(bytes4) view returns (bool)",
  "function addr(bytes32 node) view returns (address)",
  "function resolve(bytes name, bytes data) view returns (bytes)",
]);
const RESOLVER = registryAbi.getFunction("resolver")!.selector;
const SUPPORTS = resolverAbi.getFunction("supportsInterface")!.selector;
const ADDR = resolverAbi.getFunction("addr")!.selector;
const RESOLVE = resolverAbi.getFunction("resolve")!.selector;

export function fakeEns(init: Partial<FakeEnsState> = {}, resolverAddress: string = TEST_ENS.resolver): {
  state: FakeEnsState;
  registry: (data: string) => string;
  resolver: (data: string) => string;
} {
  const state: FakeEnsState = { names: {}, resolverOnly: [], wildcard: false, subnames: {}, offchain: false, ...init };
  const nodes = () => new Map([...Object.keys(state.names), ...state.resolverOnly].map((n) => [namehash(n), n] as const));
  const addressOf = (node: string, viaResolve: boolean): string => {
    const name = nodes().get(node);
    if (name !== undefined && state.names[name] !== undefined) return state.names[name] as string;
    if (viaResolve) for (const [sub, address] of Object.entries(state.subnames)) if (namehash(sub) === node) return address;
    return ZeroAddress;
  };
  const registry = (data: string): string => {
    // error-message-ok: a fake contract reverting, as a real one does for an unknown function
    if (data.slice(0, 10) !== RESOLVER) throw new Error("unknown function");
    const [node] = registryAbi.decodeFunctionData("resolver", data);
    return abi.encode(["address"], [nodes().has(String(node)) ? resolverAddress : ZeroAddress]);
  };
  const resolver = (data: string): string => {
    const sel = data.slice(0, 10);
    if (sel === SUPPORTS) {
      const [id] = resolverAbi.decodeFunctionData("supportsInterface", data);
      return abi.encode(["bool"], [id === "0x01ffc9a7" || id === "0x3b3b57de" || (state.wildcard && id === "0x9061b923")]);
    }
    if (state.offchain) throw new Error("OffchainLookup");
    if (sel === ADDR) {
      const [node] = resolverAbi.decodeFunctionData("addr", data);
      return abi.encode(["address"], [addressOf(String(node), false)]);
    }
    if (sel === RESOLVE && state.wildcard) {
      const [, inner] = resolverAbi.decodeFunctionData("resolve", data);
      const [node] = resolverAbi.decodeFunctionData("addr", String(inner));
      return abi.encode(["bytes"], [abi.encode(["address"], [addressOf(String(node), true)])]);
    }
    // error-message-ok: a fake contract reverting, as a real one does for an unknown function
    throw new Error("unknown function");
  };
  return { state, registry, resolver };
}

/** The test names on a mock provider, at TEST_ENS's addresses. Pass `TEST_ENS_CONFIG` to the controller. */
export function installTestEns(provider: MockEip1193Provider, init: Partial<FakeEnsState> = {}): FakeEnsState {
  const ens = fakeEns({ names: { ...TEST_ENS.names }, ...init });
  provider.contracts.set(TEST_ENS.registry.toLowerCase(), ens.registry);
  provider.contracts.set(TEST_ENS.resolver.toLowerCase(), ens.resolver);
  return ens.state;
}
