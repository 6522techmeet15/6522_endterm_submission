import { describe, expect, it } from "vitest";
import { ANVIL_CHAIN_ID, ANVIL_STATE_FILE, anvilArgs, anvilRpcUrl } from "../../../packages/shared/config/local-chain.mjs";
import { appRpcUrl, DEFAULT_PUBLIC_RPC, NETWORKS, networkFromSettings, offeredNetworks, selectNetwork } from "../../../packages/shared/config/networks.js";
import { DELEGATION_FRAMEWORK, DELEGATION_FRAMEWORK_V1_3_0, delegationFrameworkOn } from "../../../packages/shared/config/delegation.js";
import { COW } from "../../../packages/shared/config/cow.js";
import { ENS_REGISTRIES } from "../../../packages/shared/config/ens.js";
import { NETWORK_DATA } from "../../../packages/shared/config/network-data.js";
import { ANVIL_PRICE_FEED, PRICE_FEEDS } from "../../../packages/shared/config/price-feeds.js";
import { ANVIL_TEST_TOKEN, AUTOMATIC_PAYMENT_TOKENS, TOKEN_LISTS } from "../../../packages/shared/config/tokens.js";
import { ANVIL_UNISWAP, UNISWAP } from "../../../packages/shared/config/uniswap.js";

describe("networkFromSettings", () => {
  it("puts the local chain on ports.anvil", () => {
    const n = networkFromSettings({ "network.name": "anvil", "network.rpc_url": "", "ports.anvil": 8600 });
    expect(n.rpcUrl).toBe("http://127.0.0.1:8600");
    expect(n.chainId).toBe(ANVIL_CHAIN_ID);
  });

  it("uses network.rpc_url when it is set", () => {
    const n = networkFromSettings({ "network.name": "anvil", "network.rpc_url": "http://127.0.0.1:9999", "ports.anvil": 8600 });
    expect(n.rpcUrl).toBe("http://127.0.0.1:9999");
  });

  it("leaves Sepolia's RPC to the wallet", () => {
    const n = networkFromSettings({ "network.name": "sepolia", "network.rpc_url": "", "ports.anvil": 8600 });
    expect(n).toEqual(NETWORKS.sepolia);
  });

  it("gives network.rpc_url only to ethps.toml's network: another network the page picks gets none", () => {
    const s = { "network.name": "sepolia", "network.rpc_url": "https://sepolia-node.example", "ports.anvil": 8600 };
    expect(networkFromSettings(s).rpcUrl).toBe("https://sepolia-node.example");
    expect(networkFromSettings(s, "ethereum")).toEqual(NETWORKS.ethereum);
  });
});

describe("offeredNetworks", () => {
  it("offers every listed network, ethps.toml's first, and the local chain only when ethps.toml runs it", () => {
    expect(offeredNetworks({ "network.name": "sepolia", "network.rpc_url": "", "ports.anvil": 8600 }).map((n) => n.key)).toEqual(["sepolia", "ethereum"]);
    const local = offeredNetworks({ "network.name": "anvil", "network.rpc_url": "", "ports.anvil": 8600 });
    expect(local.map((n) => n.key)).toEqual(["anvil", "sepolia", "ethereum"]);
    expect(local[0]!.rpcUrl).toBe("http://127.0.0.1:8600");
  });
});

describe("the local chain", () => {
  it("runs on loopback without CORS, with the saved chain unless the state file is null", () => {
    expect(anvilRpcUrl(8600)).toBe("http://127.0.0.1:8600");
    expect(anvilArgs(8600, ANVIL_STATE_FILE)).toEqual([
      "--chain-id", String(ANVIL_CHAIN_ID), "--host", "127.0.0.1", "--port", "8600", "--no-cors", "--state", ANVIL_STATE_FILE, "--state-interval", "1",
    ]);
    expect(anvilArgs(8600, null)).toEqual(["--chain-id", String(ANVIL_CHAIN_ID), "--host", "127.0.0.1", "--port", "8600", "--no-cors"]);
  });
});

describe("networks.json", () => {
  it("builds every network, with Sepolia's explorer and public node from the file", () => {
    expect(NETWORKS.sepolia.chainId).toBe(11155111);
    expect(NETWORKS.sepolia.blockExplorerUrl).toBe("https://sepolia.etherscan.io");
    expect(DEFAULT_PUBLIC_RPC.sepolia).toMatch(/^https:\/\//);
    for (const key of Object.keys(NETWORK_DATA)) {
      expect(TOKEN_LISTS[key], key).toBeDefined();
      expect(selectNetwork(key).key).toBe(key);
    }
  });

  it("refuses an unlisted network, naming the ones it knows", () => {
    expect(() => selectNetwork("mainnet")).toThrow(/sepolia, ethereum, anvil/);
  });

  it("has Ethereum mainnet with the addresses checked on-chain, low caps, and no limit orders", () => {
    expect(NETWORKS.ethereum).toMatchObject({ chainId: 1, name: "Ethereum", currencySymbol: "ETH", blockExplorerUrl: "https://etherscan.io", isLocal: false });
    expect(TOKEN_LISTS.ethereum!.map((t) => [t.symbol, t.address, t.decimals, t.maxTransfer])).toEqual([
      ["USDC", "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", 6, "250"],
      ["USDT", "0xdAC17F958D2ee523a2206206994597C13D831ec7", 6, "250"],
      ["DAI", "0x6B175474E89094C44Da98b954EedeAC495271d0F", 18, "250"],
      ["WETH", "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", 18, "0.1"],
    ]);
    expect(UNISWAP.ethereum).toMatchObject({ router: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45", quoter: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e", weth: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2" });
    expect(PRICE_FEEDS.ethereum).toMatchObject({ ethUsd: "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419", decimals: 8, description: "ETH / USD" });
    expect(ENS_REGISTRIES.ethereum?.registry).toBe("0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e");
    expect(AUTOMATIC_PAYMENT_TOKENS.ethereum).toEqual(["USDC"]);
    expect(COW.ethereum).toBeUndefined();
  });

  it("uses the public node only when network.use_public_rpc allows it", () => {
    expect(appRpcUrl(NETWORKS.sepolia)).toBe(DEFAULT_PUBLIC_RPC.sepolia);
    expect(appRpcUrl(NETWORKS.sepolia, false)).toBe("");
    expect(appRpcUrl({ key: "sepolia", rpcUrl: "https://mine.example" }, false)).toBe("https://mine.example");
  });

  it("only lists automatic-payment tokens the network has", () => {
    for (const [key, symbols] of Object.entries(AUTOMATIC_PAYMENT_TOKENS)) {
      for (const s of symbols) expect(TOKEN_LISTS[key]?.some((t) => t.symbol === s), `${key} ${s}`).toBe(true);
    }
  });

  it("keeps the local deploy fixtures on the file's addresses", () => {
    expect(TOKEN_LISTS.anvil.map((t) => t.address)).toEqual([ANVIL_TEST_TOKEN.address, ANVIL_UNISWAP.swapToken.address]);
    expect(UNISWAP.anvil?.router).toBe(ANVIL_UNISWAP.router);
    expect(PRICE_FEEDS.anvil?.ethUsd).toBe(ANVIL_PRICE_FEED.ethUsd);
  });
});

describe("the delegation framework on each network", () => {
  it("pins the same addresses everywhere, with the code hashes of that chain", () => {
    const manager = DELEGATION_FRAMEWORK_V1_3_0.delegationManager.toLowerCase();
    for (const key of Object.keys(NETWORK_DATA)) {
      const fw = DELEGATION_FRAMEWORK[key]!;
      expect(fw.delegationManager, key).toBe(DELEGATION_FRAMEWORK_V1_3_0.delegationManager);
      expect(Object.keys(fw.codeHashes), key).toHaveLength(15);
    }
    // DelegationManager's code holds its chain ID and EIP-712 domain: its hash differs per chain.
    expect(DELEGATION_FRAMEWORK.ethereum!.codeHashes[manager]).toBe("0x762a7ccac3fba1fce7751870298c097c0d050451d9b4a1f0935e65dc4078d1d3");
    expect(DELEGATION_FRAMEWORK.sepolia.codeHashes[manager]).toBe("0x49c7f94924ffb53300b7e8ee613814d5ba587fd886177f1e72b3203bf17da673");
    // Anvil runs a copy of Sepolia's code (pnpm deploy:delegation).
    expect(DELEGATION_FRAMEWORK.anvil.codeHashes).toEqual(DELEGATION_FRAMEWORK.sepolia.codeHashes);
    expect(delegationFrameworkOn(DELEGATION_FRAMEWORK_V1_3_0, 10)).toBeNull();
  });
});
