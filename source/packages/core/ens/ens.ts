import { dnsEncode, ensNormalize, getAddress, Interface, namehash, ZeroAddress } from "ethers";
import type { Address, Hex } from "../wallet/types.js";
import { AccessLayerError } from "../../shared/errors/errors.js";
import type { EnsConfig } from "../../shared/config/ens.js";

/**
 * ENS names as recipients ("send 0.1 ETH to alice.eth", #180). The address comes only from the app's
 * own ENS registry (`packages/shared/config/ens.ts`), read with `eth_call` through the RPC the app
 * already uses. The model never supplies an address for a name, and nothing here calls an ENS API.
 *
 * Only `.eth` names are recognised; DNS names imported into ENS ("example.com") are not, so a web
 * address is never read as a recipient.
 */

/** Anything that can make a read-only contract call (the wallet adapter does). */
export interface EnsCaller {
  call(request: { readonly to: Address; readonly data: Hex }): Promise<Hex>;
}

/** A name, the address it pointed to, and where that was read: what a proposal keeps and checks again. */
export interface EnsResolution {
  /** The normalised name (ENSIP-15), as the card shows it. */
  readonly name: string;
  readonly address: Address;
  readonly registry: Address;
  readonly resolver: Address;
}

/** Longest name looked up: DNS's limit, which ENS's wire format shares. */
export const MAX_ENS_NAME_LENGTH = 255;

/** Labels separated by dots, ending in `.eth`, no spaces. Unicode labels are allowed; normalising decides. */
const ENS_SHAPE = /^[^\s.]+(?:\.[^\s.]+)*\.eth$/iu;

/** ENSIP-10: the resolver can answer for names under its own (wildcard), through `resolve(bytes,bytes)`. */
const EXTENDED_RESOLVER = "0x9061b923";

const registryAbi = new Interface(["function resolver(bytes32 node) view returns (address)"]);
const resolverAbi = new Interface([
  "function supportsInterface(bytes4 interfaceID) view returns (bool)",
  "function addr(bytes32 node) view returns (address)",
  "function resolve(bytes name, bytes data) view returns (bytes)",
]);

export const NO_ENS_MESSAGE = "ENS names cannot be looked up on this network. Ask the user for the recipient's 0x address instead.";
export const ENS_READ_FAILED_MESSAGE =
  "The ENS name could not be looked up on the network, so nothing was prepared. Check your connection and try again, or ask the user for the 0x address.";

export function invalidNameMessage(raw: string): string {
  return `"${raw.slice(0, 64)}" is not a valid ENS name (it may use look-alike or unsupported characters). Ask the user for the exact name or the 0x address.`;
}

export function noResolverMessage(name: string, network: string): string {
  return `The ENS name ${name} is not registered on ${network}, or has no address set there. Ask the user for the 0x address instead.`;
}

export function noAddressMessage(name: string, network: string): string {
  return `The ENS name ${name} has no Ethereum address set on ${network}. Ask the user for the 0x address instead.`;
}

export function unreadableNameMessage(name: string): string {
  return `The ENS name ${name} could not be read: it may be stored off the chain, which ETHPS does not look up. Ask the user for the 0x address instead.`;
}

/** Whether a recipient is written like an ENS name (`label.eth`, `sub.label.eth`). Says nothing about validity. */
export function looksLikeEnsName(value: string): boolean {
  const v = value.trim();
  return v.length <= MAX_ENS_NAME_LENGTH && !/^0x/i.test(v) && ENS_SHAPE.test(v);
}

/**
 * The name in ENSIP-15 normal form ("ViTalik.ETH" → "vitalik.eth"), or null when it is not a valid name:
 * a name with confusable characters or invisible marks is refused, never "fixed" into another name.
 */
export function normalizeEnsName(value: string): string | null {
  const v = value.trim();
  if (!looksLikeEnsName(v)) return null;
  let name: string;
  try {
    name = ensNormalize(v);
  } catch {
    return null;
  }
  return looksLikeEnsName(name) ? name : null;
}

/**
 * Looks `name` up in the network's ENS registry. Throws `INVALID_ARGUMENTS` for a name that is not valid,
 * `ENS_NOT_RESOLVED` when the name has no resolver or no address, or the read fails. `network` is the
 * network's name for the messages ("Sepolia").
 *
 * The resolver is the one the registry gives for the name, or (ENSIP-10) for its closest parent with one,
 * which must then answer for names under it. A resolver that sends the reader elsewhere (CCIP-read, names
 * stored off the chain) is not followed: the call fails and the name is refused.
 */
export async function resolveEnsName(caller: EnsCaller, config: EnsConfig | undefined, value: string, network: string): Promise<EnsResolution> {
  if (!config) throw new AccessLayerError("ENS_NOT_RESOLVED", NO_ENS_MESSAGE);
  const name = normalizeEnsName(value);
  if (name === null) throw new AccessLayerError("INVALID_ARGUMENTS", invalidNameMessage(value.trim()));
  const registry = getAddress(config.registry) as Address;
  const node = namehash(name);

  const found = await findResolver(caller, registry, name, network);
  const wildcard = await supportsWildcard(caller, found.resolver);
  if (!found.exact && !wildcard) throw new AccessLayerError("ENS_NOT_RESOLVED", noResolverMessage(name, network));

  const addrCall = resolverAbi.encodeFunctionData("addr", [node]) as Hex;
  let answer: Hex;
  try {
    answer = wildcard
      ? (resolverAbi.decodeFunctionResult(
          "resolve",
          await caller.call({ to: found.resolver, data: resolverAbi.encodeFunctionData("resolve", [dnsEncode(name, MAX_ENS_NAME_LENGTH), addrCall]) as Hex }),
        )[0] as Hex)
      : await caller.call({ to: found.resolver, data: addrCall });
  } catch {
    throw new AccessLayerError("ENS_NOT_RESOLVED", unreadableNameMessage(name));
  }
  let address: string;
  try {
    address = getAddress(String(resolverAbi.decodeFunctionResult("addr", answer)[0]));
  } catch {
    throw new AccessLayerError("ENS_NOT_RESOLVED", unreadableNameMessage(name));
  }
  if (address === ZeroAddress) throw new AccessLayerError("ENS_NOT_RESOLVED", noAddressMessage(name, network));
  return { name, address: address as Address, registry, resolver: found.resolver };
}

/** The resolver set for `name`, or for its closest parent below the top-level `eth`. */
async function findResolver(caller: EnsCaller, registry: Address, name: string, network: string): Promise<{ resolver: Address; exact: boolean }> {
  for (let current = name; current.includes("."); current = current.slice(current.indexOf(".") + 1)) {
    let data: Hex;
    try {
      data = await caller.call({ to: registry, data: registryAbi.encodeFunctionData("resolver", [namehash(current)]) as Hex });
    } catch {
      throw new AccessLayerError("ENS_NOT_RESOLVED", ENS_READ_FAILED_MESSAGE);
    }
    let resolver: string;
    try {
      resolver = getAddress(String(registryAbi.decodeFunctionResult("resolver", data)[0]));
    } catch {
      // An account without code answers "0x": the configured registry is not there.
      throw new AccessLayerError("ENS_NOT_RESOLVED", NO_ENS_MESSAGE);
    }
    if (resolver !== ZeroAddress) return { resolver: resolver as Address, exact: current === name };
  }
  throw new AccessLayerError("ENS_NOT_RESOLVED", noResolverMessage(name, network));
}

/** Whether the resolver answers for names under its own (ENSIP-10). Any failure reads as no. */
async function supportsWildcard(caller: EnsCaller, resolver: Address): Promise<boolean> {
  try {
    const data = await caller.call({ to: resolver, data: resolverAbi.encodeFunctionData("supportsInterface", [EXTENDED_RESOLVER]) as Hex });
    return resolverAbi.decodeFunctionResult("supportsInterface", data)[0] === true;
  } catch {
    return false;
  }
}
