// Foundry, Ollama and uv from their GitHub releases, for this user only (#325).
import { describe, expect, it } from "vitest";
import { foundryAsset, hashFor, ollamaAsset, uvAsset, uvFolder } from "../../../scripts/ethps/tools.mjs";

describe("the release file for each computer", () => {
  it("picks Foundry's archive, and none where there is no build", () => {
    expect(foundryAsset("linux", "amd64")).toMatch(/^foundry_v[\d.]+_linux_amd64\.tar\.gz$/);
    expect(foundryAsset("darwin", "arm64")).toMatch(/_darwin_arm64\.tar\.gz$/);
    expect(foundryAsset("win32", "amd64")).toMatch(/_win32_amd64\.zip$/);
    expect(foundryAsset("win32", "arm64")).toBeNull();
    expect(foundryAsset("freebsd", "amd64")).toBeNull();
  });

  it("picks Ollama's command-line build", () => {
    expect(ollamaAsset("linux", "arm64")).toBe("ollama-linux-arm64.tar.zst");
    expect(ollamaAsset("darwin", "arm64")).toBe("ollama-darwin.tgz");
    expect(ollamaAsset("win32", "amd64")).toBe("ollama-windows-amd64.zip");
    expect(ollamaAsset("linux", null)).toBeNull();
  });

  it("picks uv's archive by its target name, and none where there is no build", () => {
    expect(uvAsset("darwin", "arm64")).toBe("uv-aarch64-apple-darwin.tar.gz");
    expect(uvAsset("darwin", "amd64")).toBe("uv-x86_64-apple-darwin.tar.gz");
    expect(uvAsset("linux", "amd64")).toBe("uv-x86_64-unknown-linux-gnu.tar.gz");
    expect(uvAsset("linux", "arm64")).toBe("uv-aarch64-unknown-linux-gnu.tar.gz");
    expect(uvAsset("win32", "amd64")).toBe("uv-x86_64-pc-windows-msvc.zip");
    expect(uvAsset("win32", "arm64")).toBe("uv-aarch64-pc-windows-msvc.zip");
    expect(uvAsset("linux", null)).toBeNull();
    expect(uvAsset("freebsd", "amd64")).toBeNull();
  });

  it("takes uv's programs from the archive's top folder; a Windows zip has none", () => {
    expect(uvFolder("uv-aarch64-apple-darwin.tar.gz")).toBe("uv-aarch64-apple-darwin");
    expect(uvFolder("uv-x86_64-unknown-linux-gnu.tar.gz")).toBe("uv-x86_64-unknown-linux-gnu");
    expect(uvFolder("uv-x86_64-pc-windows-msvc.zip")).toBe("");
  });
});

describe("hashFor", () => {
  const h = "a".repeat(64);
  it("reads both checksum list styles", () => {
    expect(hashFor(`${h}  ./ollama-darwin.tgz\n${"b".repeat(64)}  ./other`, "ollama-darwin.tgz")).toBe(h);
    expect(hashFor(`${h.toUpperCase()} *foundry.zip`, "foundry.zip")).toBe(h);
    // uv's <file>.sha256, as published for 0.13.7.
    expect(hashFor(`${h} *uv-aarch64-apple-darwin.tar.gz\n`, "uv-aarch64-apple-darwin.tar.gz")).toBe(h);
  });
  it("returns nothing for a missing file or a bad hash", () => {
    expect(hashFor(`${h}  ./x`, "y")).toBe("");
    expect(hashFor("nothex  ./x", "x")).toBe("");
  });
});

describe("the icon's Node (#330)", () => {
  it("prefers the Node ETHPS installed, which does not move", async () => {
    const { iconNode } = await import("../../../scripts/ethps/shortcuts.mjs");
    const { join } = await import("node:path");
    const home = "/h/ethps";
    const own = process.platform === "win32" ? join(home, `node-v${process.versions.node}-win-${process.arch}`, "node.exe") : join(home, `node-v${process.versions.node}`, "bin", "node");
    expect(iconNode({ home, current: "/nvm/node", exists: (p: string) => p === own })).toBe(own);
    expect(iconNode({ home, current: "/nvm/node", exists: () => false })).toBe("/nvm/node");
  });
});
