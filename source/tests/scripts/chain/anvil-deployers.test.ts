import { readFileSync } from "node:fs";
import { getAddress, getCreateAddress } from "ethers";
import { describe, expect, it } from "vitest";
import { ANVIL_COW } from "../../../packages/shared/config/cow.js";
import { ANVIL_PRICE_FEED } from "../../../packages/shared/config/price-feeds.js";
import { ANVIL_TEST_TOKEN } from "../../../packages/shared/config/tokens.js";
import { ANVIL_UNISWAP } from "../../../packages/shared/config/uniswap.js";
import { COW_DEPLOYER } from "../../../scripts/chain/deploy-cow.js";

/**
 * Each local deploy script sends from its own Anvil account at fixed nonces, so its contracts land at
 * fixed addresses. Two scripts on one account would race for the same address: when CoW and the price
 * feed shared account #7, whichever ran second either refused or (the feed) took the CoW allow-list
 * contract for the ETH / USD price.
 */
const DEPLOYERS = {
  "pnpm deploy:price-feed": ANVIL_PRICE_FEED.deployer,
  "pnpm deploy:cow": ANVIL_COW.deployer,
  "pnpm deploy:uniswap": ANVIL_UNISWAP.deployer,
  "pnpm deploy:test-token": ANVIL_TEST_TOKEN.deployer,
};

const shellDeployer = (script: string) =>
  getAddress(/^DEPLOYER=(0x[0-9a-fA-F]{40})$/m.exec(readFileSync(new URL(`../../../scripts/chain/${script}`, import.meta.url), "utf8"))![1]);

describe("local deploy scripts' Anvil accounts", () => {
  it("each script deploys from an account no other script uses", () => {
    const accounts = Object.values(DEPLOYERS).map((a) => getAddress(a));
    expect(new Set(accounts).size).toBe(accounts.length);
  });

  it("the scripts send from the accounts the settings name", () => {
    expect(shellDeployer("deploy-price-feed.sh")).toBe(getAddress(ANVIL_PRICE_FEED.deployer));
    expect(shellDeployer("deploy-test-token.sh")).toBe(getAddress(ANVIL_TEST_TOKEN.deployer));
    expect(getAddress(COW_DEPLOYER)).toBe(getAddress(ANVIL_COW.deployer));
  });

  it("the price feed and the CoW contracts are at different addresses", () => {
    expect(getAddress(ANVIL_PRICE_FEED.ethUsd)).toBe(getCreateAddress({ from: ANVIL_PRICE_FEED.deployer, nonce: 0 }));
    expect(getAddress(ANVIL_COW.authenticator)).toBe(getCreateAddress({ from: ANVIL_COW.deployer, nonce: 0 }));
    expect(getAddress(ANVIL_COW.settlement)).toBe(getCreateAddress({ from: ANVIL_COW.deployer, nonce: 1 }));
    expect(getAddress(ANVIL_COW.vaultRelayer)).toBe(getCreateAddress({ from: ANVIL_COW.settlement, nonce: 1 }));
    expect(getAddress(ANVIL_COW.authenticator)).not.toBe(getAddress(ANVIL_PRICE_FEED.ethUsd));
  });
});
