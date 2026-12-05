import { describe, expect, it } from "vitest";
import type { Address, Hex } from "../../../packages/core/wallet/types.js";
import { AccessLayerError } from "../../../packages/shared/errors/errors.js";
import { ENS_REGISTRIES } from "../../../packages/shared/config/ens.js";
import { looksLikeEnsName, NO_ENS_MESSAGE, normalizeEnsName, resolveEnsName, type EnsCaller } from "../../../packages/core/ens/ens.js";
import { fakeEns, TEST_ENS, TEST_ENS_CONFIG, type FakeEnsState } from "../../helpers/mock-ens.js";

const ALICE = TEST_ENS.names["alice.eth"];
const CONFIG = TEST_ENS_CONFIG;

function chain(init: Partial<FakeEnsState> = {}, opts: { registryDown?: boolean } = {}): EnsCaller & { state: FakeEnsState; calls: { to: Address; data: Hex }[] } {
  const ens = fakeEns({ names: { ...TEST_ENS.names }, ...init });
  const calls: { to: Address; data: Hex }[] = [];
  return {
    state: ens.state,
    calls,
    async call(req) {
      calls.push(req);
      const to = req.to.toLowerCase();
      if (to === TEST_ENS.registry.toLowerCase()) {
        if (opts.registryDown) throw new Error("connection refused");
        return ens.registry(req.data) as Hex;
      }
      if (to === TEST_ENS.resolver.toLowerCase()) return ens.resolver(req.data) as Hex;
      return "0x";
    },
  };
}

async function refusal(p: Promise<unknown>): Promise<AccessLayerError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(AccessLayerError);
  return err as AccessLayerError;
}

describe("looksLikeEnsName", () => {
  it("accepts .eth names and subnames, any case", () => {
    for (const v of ["alice.eth", "ViTaLiK.ETH", "pay.alice.eth", " alice.eth ", "café.eth", "🦊.eth"]) expect(looksLikeEnsName(v), v).toBe(true);
  });
  it("refuses addresses, plain words, other top-level names and spaced text", () => {
    for (const v of ["0xabc.eth", "alice", "eth", ".eth", "alice.com", "alice .eth", "alice..eth", "alice.eth.com", `${"a".repeat(260)}.eth`]) {
      expect(looksLikeEnsName(v), v).toBe(false);
    }
  });
});

describe("normalizeEnsName", () => {
  it("returns the ENSIP-15 form", () => {
    expect(normalizeEnsName("ViTaLiK.ETH")).toBe("vitalik.eth");
    expect(normalizeEnsName(" pay.Alice.eth ")).toBe("pay.alice.eth");
  });
  it("refuses a name with confusable or invisible characters instead of fixing it", () => {
    // Cyrillic "а" mixed into Latin letters, and a zero-width joiner.
    expect(normalizeEnsName("аlice.eth".replace("аl", "аl"))).toBeNull();
    expect(normalizeEnsName("paуpal.eth")).toBeNull();
    expect(normalizeEnsName("ali‍ce.eth")).toBeNull();
  });
});

describe("ENS registries", () => {
  it("Sepolia has one; the local chain has none (ENS names are paid on Sepolia only)", () => {
    expect(ENS_REGISTRIES.sepolia?.registry).toBe("0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e");
    expect(ENS_REGISTRIES.anvil).toBeUndefined();
  });
});

describe("resolveEnsName", () => {
  it("reads the address from the resolver the registry names", async () => {
    const c = chain();
    const r = await resolveEnsName(c, CONFIG, "Alice.ETH", "Anvil Local");
    expect(r).toEqual({ name: "alice.eth", address: ALICE, registry: TEST_ENS.registry, resolver: TEST_ENS.resolver });
  });

  it("says when the network has no ENS registry", async () => {
    const err = await refusal(resolveEnsName(chain(), undefined, "alice.eth", "Anvil Local"));
    expect(err.code).toBe("ENS_NOT_RESOLVED");
    expect(err.message).toBe(NO_ENS_MESSAGE);
  });

  it("refuses an invalid name before reading anything", async () => {
    const c = chain();
    const err = await refusal(resolveEnsName(c, CONFIG, "ali‍ce.eth", "Anvil Local"));
    expect(err.code).toBe("INVALID_ARGUMENTS");
    expect(c.calls).toEqual([]);
  });

  it("refuses a name that is not registered, naming the network", async () => {
    const err = await refusal(resolveEnsName(chain(), CONFIG, "nobody.eth", "Anvil Local"));
    expect(err.code).toBe("ENS_NOT_RESOLVED");
    expect(err.message).toContain("not registered on Anvil Local");
  });

  it("refuses a name whose address is not set", async () => {
    const err = await refusal(resolveEnsName(chain({ names: { "empty.eth": "0x0000000000000000000000000000000000000000" } }), CONFIG, "empty.eth", "Anvil Local"));
    expect(err.code).toBe("ENS_NOT_RESOLVED");
    expect(err.message).toContain("has no Ethereum address set");
  });

  it("refuses a subname whose parent's resolver does not answer for names under it", async () => {
    const err = await refusal(resolveEnsName(chain(), CONFIG, "pay.alice.eth", "Anvil Local"));
    expect(err.code).toBe("ENS_NOT_RESOLVED");
  });

  it("asks a wildcard resolver (ENSIP-10) for a subname through resolve()", async () => {
    const bob = TEST_ENS.names["bob.eth"];
    // pay.alice.eth has no registry entry: the resolver of its parent alice.eth answers for it.
    expect((await resolveEnsName(chain({ wildcard: true, subnames: { "pay.alice.eth": bob } }), CONFIG, "pay.alice.eth", "Anvil Local")).address).toBe(bob);
    // The same resolver without wildcard support: the subname is not registered.
    await expect(resolveEnsName(chain({ subnames: { "pay.alice.eth": bob } }), CONFIG, "pay.alice.eth", "Anvil Local")).rejects.toMatchObject({ code: "ENS_NOT_RESOLVED" });
  });

  it("refuses a name the resolver cannot answer on the chain (off-chain lookup)", async () => {
    const err = await refusal(resolveEnsName(chain({ offchain: true }), CONFIG, "alice.eth", "Anvil Local"));
    expect(err.code).toBe("ENS_NOT_RESOLVED");
    expect(err.message).toContain("off the chain");
  });

  it("says the network could not be read when the registry call fails", async () => {
    const err = await refusal(resolveEnsName(chain({}, { registryDown: true }), CONFIG, "alice.eth", "Anvil Local"));
    expect(err.code).toBe("ENS_NOT_RESOLVED");
    expect(err.message).toContain("could not be looked up");
  });

  it("refuses when no registry contract is at the configured address", async () => {
    const empty: EnsCaller = { call: async () => "0x" };
    const err = await refusal(resolveEnsName(empty, CONFIG, "alice.eth", "Anvil Local"));
    expect(err.message).toBe(NO_ENS_MESSAGE);
  });
});
