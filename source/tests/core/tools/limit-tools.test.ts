import { describe, expect, it } from "vitest";
import type { LimitOrderAgentPort } from "../../../packages/core/limit/limit-controller.js";
import { AddressBook } from "../../../packages/core/permissions/address-book.js";
import { AgentToolRegistry } from "../../../packages/core/tools/registry.js";
import { AGENT_TOOL_SPECS } from "../../../packages/core/tools/tool-specs.js";

const OWNER = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";
const UID = `0x${"ab".repeat(32)}${OWNER.slice(2)}6553f100`;

function fakePort() {
  const calls: { name: string; args: unknown }[] = [];
  const port: LimitOrderAgentPort = {
    proposeLimitOrder: async (args) => (calls.push({ name: "propose", args }), { status: "awaiting_user_approval", proposalId: "lo_1", summary: {}, message: "card" }),
    listLimitOrders: async () => (calls.push({ name: "list", args: null }), { orders: [] }),
    proposeCancelLimitOrder: async (args) => (calls.push({ name: "cancel", args }), { status: "awaiting_user_approval", proposalId: "lo_2", summary: {}, message: "card" }),
  };
  return { port, calls };
}

// The registry's transfer port is never reached by these tools.
const unusedPort = new Proxy({}, { get: () => () => Promise.reject(new Error("not used")) }) as never;

describe("limit order tools", () => {
  it("are proposal and read tools only; none can approve, sign or send", () => {
    const specs = AGENT_TOOL_SPECS.filter((s) => s.name.includes("limit"));
    expect(specs.map((s) => [s.name, s.kind])).toEqual([
      ["propose_limit_order", "proposal"],
      ["list_limit_orders", "read_only"],
      ["propose_cancel_limit_order", "proposal"],
    ]);
    // The model cannot even name a receiver, fee, contract or expiry time.
    const props = Object.keys((specs[0]!.parameters as { properties: object }).properties);
    expect(props.sort()).toEqual(["buyToken", "expiry", "limitPrice", "marketDirection", "percentFromMarket", "priceUnit", "reason", "sellAmount", "sellToken"]);
  });

  it("route to the limit-order port with the raw arguments", async () => {
    const { port, calls } = fakePort();
    const registry = new AgentToolRegistry(unusedPort, new AddressBook([]), undefined, undefined, { port });
    const args = { sellToken: "ETH", buyToken: "USDC", sellAmount: "0.1", limitPrice: "2500" };
    expect(await registry.dispatch("propose_limit_order", JSON.stringify(args))).toMatchObject({ ok: true, result: { proposalId: "lo_1" } });
    expect(await registry.dispatch("propose_cancel_limit_order", JSON.stringify({ orderId: UID }))).toMatchObject({ ok: true });
    expect(await registry.dispatch("list_limit_orders", "{}")).toMatchObject({ ok: true });
    expect(await registry.dispatch("list_limit_orders", '{"owner":"x"}')).toMatchObject({ ok: false, error: { code: "INVALID_ARGUMENTS" } });
    expect(calls.map((c) => c.name)).toEqual(["propose", "cancel", "list"]);
    expect(calls[0]?.args).toEqual(args);
  });

  it("get_transaction_status finds a limit-order card; other IDs still go to the transfer controller", async () => {
    const { port } = fakePort();
    const status = { proposalId: "lo_1", kind: "limit_order", state: "awaiting_user_approval" };
    const withStatus: LimitOrderAgentPort = { ...port, limitStatus: (id) => (id === "lo_1" ? status : null) };
    const transfers = { getTransactionStatus: async (q: unknown) => ({ asked: q }) } as never;
    const registry = new AgentToolRegistry(transfers, new AddressBook([]), undefined, undefined, { port: withStatus });
    expect(await registry.dispatch("get_transaction_status", '{"proposalId":"lo_1"}')).toMatchObject({ ok: true, result: status });
    expect(await registry.dispatch("get_transaction_status", '{"proposalId":"p_9"}')).toMatchObject({ ok: true, result: { asked: { proposalId: "p_9" } } });
  });

  it("say why they are not available on a network without CoW", async () => {
    const registry = new AgentToolRegistry(unusedPort, new AddressBook([]), undefined, undefined, { unavailable: "Limit orders are not available on Mainnet here. Use a swap instead." });
    expect(await registry.dispatch("propose_limit_order", "{}")).toMatchObject({ ok: false, error: { code: "UNSUPPORTED_ACTION", message: expect.stringMatching(/not available/) } });
    const none = new AgentToolRegistry(unusedPort, new AddressBook([]));
    expect(await none.dispatch("list_limit_orders", "{}")).toMatchObject({ ok: false, error: { code: "UNSUPPORTED_ACTION" } });
  });
});

describe("ethps_note", () => {
  it("is declared for the history's notes and returns nothing new when called", async () => {
    const registry = new AgentToolRegistry(unusedPort, new AddressBook([]));
    expect(registry.specs().find((s) => s.name === "ethps_note")?.kind).toBe("read_only");
    expect(await registry.dispatch("ethps_note", "{}")).toMatchObject({ ok: true, result: { notes: [] } });
    expect(await registry.dispatch("ethps_note", '{"x":1}')).toMatchObject({ ok: false });
  });
});
