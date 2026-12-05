import { describe, expect, it } from "vitest";
import { createControlClient, type ZkapiClient } from "@/features/system/lib/control";
import { ethpsClientNote, ethText, sendAtLeast, withdrawalUnderWay, zkapiStage } from "@/features/system/lib/zkapi";

const READY: ZkapiClient = {
  supported: true,
  installed: true,
  passwordSaved: true,
  running: true,
  port: 8787,
  funding: { phase: "waiting_funds", address: "0x1414aD8D223Cdb32160daaA357BE823a6f9235E5", chainId: 11155111, ethBalanceWei: "0", depositGwei: "2935725", message: "" },
  wallet: { funded: false, balanceGwei: null, pendingSettlement: false },
};

describe("the zkAPI client's stage in Settings > System", () => {
  it("goes from installing to funding to ready", () => {
    expect(zkapiStage({ ...READY, supported: false })).toBe("unsupported");
    expect(zkapiStage({ ...READY, installed: false })).toBe("not-installed");
    expect(zkapiStage({ ...READY, passwordSaved: false })).toBe("password");
    expect(zkapiStage({ ...READY, running: false, wallet: null })).toBe("starting");
    expect(zkapiStage(READY)).toBe("funding");
    expect(zkapiStage({ ...READY, funding: { ...READY.funding!, phase: "confirming" } })).toBe("depositing");
    // Enough ETH arrived: the client sends the deposit by itself, and it waits for confirmation (#508).
    expect(zkapiStage({ ...READY, funding: { ...READY.funding!, ethBalanceWei: "3100000000000000", sendWei: "0", enough: true } })).toBe("depositing");
    expect(zkapiStage({ ...READY, funding: { ...READY.funding!, ethBalanceWei: "3000000000000000", sendWei: "400000000000000", enough: false } })).toBe("funding");
    expect(zkapiStage({ ...READY, wallet: { funded: true, balanceGwei: "2500000", pendingSettlement: false } })).toBe("active");
    expect(zkapiStage({ ...READY, funding: { ...READY.funding!, phase: "recovery_required" } })).toBe("attention");
  });

  it("shows amounts in ETH, and what to send from the client's quote of the deposit and its fee, rounded up", () => {
    expect(ethText("2500000", "gwei")).toBe("0.0025");
    expect(ethText("2936182214114890", "wei")).toBe("0.002936");
    expect(ethText("-1", "wei")).toBeNull();
    // A $5 deposit of 0.029999546 ETH and its fee: 0.03 ETH alone would leave nothing for the fee (#508).
    expect(sendAtLeast("30512345000000000")).toBe("0.0306");
    expect(sendAtLeast("0")).toBeNull();
    expect(sendAtLeast(null)).toBeNull();
  });

  it("knows when a withdrawal is reserved or under way", () => {
    const withdrawal = { phase: "ready", noteId: 11, privateGwei: "1", destination: null, message: "", receivedWei: null, maxFeeWei: null, minReceivedWei: null, transaction: null };
    expect(withdrawalUnderWay({ ...READY, withdrawal })).toBe(false);
    expect(withdrawalUnderWay({ ...READY, withdrawal: { ...withdrawal, phase: "quoted", destination: "0x2222222222222222222222222222222222222222" } })).toBe(true);
    // Without a saved withdrawal (no destination), "waiting_settlement" is only a chat message's cost being settled.
    expect(withdrawalUnderWay({ ...READY, withdrawal: { ...withdrawal, phase: "waiting_settlement" } })).toBe(false);
    expect(withdrawalUnderWay({ ...READY, withdraw: { step: "withdrawing", text: "" } })).toBe(true);
    expect(withdrawalUnderWay({ ...READY, withdraw: { step: "failed", text: "no" } })).toBe(false);
  });

  it("says under the chat box what the client ETHPS runs still needs, and points to Settings > zkAPI (#508, #509)", () => {
    const needs = (zk: ZkapiClient, local = false) => ethpsClientNote(zk, local);
    expect(needs({ ...READY, passwordSaved: false })).toMatch(/access password.*Settings > zkAPI.*messages fail/);
    expect(needs({ ...READY, passwordSaved: false })).not.toMatch(/zkapi-clientd|ethps\.local\.toml/);
    expect(needs({ ...READY, passwordSaved: false }, true)).toMatch(/model on this computer/);
    // Whether it runs is its own /healthz (`running`), never the chat server's slower /models check.
    expect(needs({ ...READY, running: false, wallet: null })).toMatch(/not running yet: ETHPS starts it/);
    expect(needs({ ...READY, wallet: null })).toBe("");
    expect(needs(READY)).toMatch(/no deposit yet: Add money in Settings > zkAPI/);
    expect(needs({ ...READY, funding: { ...READY.funding!, ethBalanceWei: "30000000000000000", sendWei: "512345000000000", enough: false } })).toMatch(/0\.03 ETH\) does not cover the deposit and its network fee/);
    expect(needs({ ...READY, funding: { ...READY.funding!, phase: "deposit_pending" } })).toMatch(/waiting for confirmation.*few minutes/);
    const active = { ...READY, wallet: { funded: true, balanceGwei: "2500000", pendingSettlement: false } };
    expect(needs(active)).toBe("");
    // An unsettled chat message is not a withdrawal (the client says "waiting_settlement" without a destination).
    const withdrawal = { phase: "waiting_settlement", noteId: 11, privateGwei: "1", destination: null, message: "", receivedWei: null, maxFeeWei: null, minReceivedWei: null, transaction: null };
    expect(needs({ ...active, withdrawal })).toBe("");
    expect(needs({ ...active, withdrawal: { ...withdrawal, destination: "0x2222222222222222222222222222222222222222" } })).toMatch(/being withdrawn/);
    // Not run by ETHPS here: the client is the user's own, and the usual note applies.
    expect(needs({ ...READY, supported: false })).toBeNull();
    expect(needs({ ...READY, installed: false })).toBeNull();
  });

  it("the chat page reads only the client's state from the control server, with its token (GET /zkapi)", async () => {
    const asked: [string, RequestInit | undefined][] = [];
    const answers = [new Response(JSON.stringify({ zkapiClient: READY })), new Response(JSON.stringify({ zkapiClient: null })), new Response("{}", { status: 403 })];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      asked.push([String(url), init]);
      const next = answers.shift();
      if (!next) throw new TypeError("offline");
      return next;
    }) as typeof fetch;
    const client = createControlClient(fetchImpl, "http://127.0.0.1:8002", "the-token");
    expect(await client.zkapi!()).toEqual(READY);
    expect(await client.zkapi!()).toBeNull(); // not the zkapi model
    expect(await client.zkapi!()).toBeUndefined(); // refused: no answer, not "no client"
    expect(await client.zkapi!()).toBeUndefined(); // ETHPS stopped
    expect(asked[0]![0]).toBe("http://127.0.0.1:8002/zkapi");
    expect((asked[0]![1]?.headers as Record<string, string>)["X-Control-Token"]).toBe("the-token");
  });
});
