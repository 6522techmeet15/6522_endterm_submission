import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module without types
import { AFTER_TOOLS_REPLY, NO_RULE_REPLY, reply, startScriptedModel } from "./scripted-model.mjs";

const TOOLS = ["get_balances", "propose_transfer"].map((name) => ({ type: "function", function: { name } }));
const user = (content: string) => ({ role: "user", content });

type Completion = {
  choices: { message: { content: string | null; tool_calls?: { function: { name: string; arguments: string } }[] }; finish_reason: string }[];
};
const first = (body: unknown) => (reply(body) as Completion).choices[0]!;
const call = (body: unknown) => {
  const c = first(body).message.tool_calls![0]!.function;
  return { name: c.name, args: JSON.parse(c.arguments) as Record<string, string> };
};

describe("scripted model", () => {
  it("asks for the balance", () => {
    expect(call({ messages: [user("What is my ETH balance?")], tools: TOOLS })).toEqual({ name: "get_balances", args: {} });
    expect(first({ messages: [user("balance")], tools: TOOLS }).finish_reason).toBe("tool_calls");
  });

  it("proposes a transfer with the amount and recipient from the message", () => {
    expect(call({ messages: [user("Send 0.01 ETH to Rahul")], tools: TOOLS })).toEqual({
      name: "propose_transfer",
      args: { action: "transfer_eth", recipient: "Rahul", amountEth: "0.01" },
    });
  });

  it("reads the message inside the chat server's tag, which the newest message carries with the network (#554)", () => {
    for (const tagged of ["<user_message>\nSend 0.01 ETH to Rahul\n</user_message>", '<user_message network="Sepolia">\nSend 0.01 ETH to Rahul\n</user_message>']) {
      expect(call({ messages: [user(tagged)], tools: TOOLS })).toEqual({
        name: "propose_transfer",
        args: { action: "transfer_eth", recipient: "Rahul", amountEth: "0.01" },
      });
    }
  });

  it("answers in words once tool results are back", () => {
    const body = { messages: [user("balance"), { role: "assistant", content: null }, { role: "tool", content: "{}" }], tools: TOOLS };
    expect(first(body)).toMatchObject({ message: { content: AFTER_TOOLS_REPLY }, finish_reason: "stop" });
  });

  it("acts on the message after the app's own get_current_time call (#400)", () => {
    const time = { role: "assistant", content: null, tool_calls: [{ id: "t", type: "function", function: { name: "get_current_time", arguments: "{}" } }] };
    const body = { messages: [user("<user_message>Send 0.01 ETH to Rahul</user_message>"), time, { role: "tool", content: "{}" }], tools: TOOLS };
    expect(call(body)).toEqual({ name: "propose_transfer", args: { action: "transfer_eth", recipient: "Rahul", amountEth: "0.01" } });
    // Once its own call's results are back too, the turn is over.
    const balance = { role: "assistant", content: null, tool_calls: [{ id: "b", type: "function", function: { name: "get_balances", arguments: "{}" } }] };
    const done = { messages: [user("balance"), time, { role: "tool", content: "{}" }, balance, { role: "tool", content: "{}" }], tools: TOOLS };
    expect(first(done).message.content).toBe(AFTER_TOOLS_REPLY);
  });

  it("calls no tool the request does not offer, or when tools are off", () => {
    expect(first({ messages: [user("balance")], tools: [] }).message.content).toBe(NO_RULE_REPLY);
    expect(first({ messages: [user("balance")], tools: TOOLS, tool_choice: "none" }).message.content).toBe(NO_RULE_REPLY);
    expect(first({ messages: [user("hello")], tools: TOOLS }).message.content).toBe(NO_RULE_REPLY);
  });

  it("serves the OpenAI-compatible route", async () => {
    const server = await startScriptedModel(0);
    try {
      const { port } = server.address() as { port: number };
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ messages: [user("balance")], tools: TOOLS }),
      });
      expect(res.status).toBe(200);
      expect(((await res.json()) as Completion).choices[0]!.finish_reason).toBe("tool_calls");
      expect((await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", body: "{" })).status).toBe(400);
    } finally {
      server.close();
    }
  });
});
