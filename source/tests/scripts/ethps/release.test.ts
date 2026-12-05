import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LAYOUT } from "../../../packages/shared/config/install.mjs";
// @ts-expect-error: plain ESM scripts without type declarations
import { assetName, checkForUpdate, compareVersions, installUpdate, sameFiles, versionFromTag } from "../../../scripts/ethps/release.mjs";
// @ts-expect-error: plain ESM scripts without type declarations
import { stageRelease } from "../../../scripts/release/stage.mjs";

type Reply = { ok: boolean; stdout?: string; stderr?: string } | null;
const temp = (name: string) => mkdtempSync(join(tmpdir(), `ethps-${name}-`));

/** A fake gh: answers by the first two arguments, records every call. */
function fakeGh(answers: Record<string, Reply>) {
  const calls: string[][] = [];
  const gh = async (args: string[]) => {
    calls.push(args);
    const answer = answers[args.slice(0, 2).join(" ")];
    return answer === undefined ? { ok: false, stdout: "", stderr: "unexpected" } : answer;
  };
  return { gh, calls };
}

function copyWith(marker: object): string {
  const root = temp("copy");
  writeFileSync(join(root, LAYOUT.marker), JSON.stringify(marker));
  return root;
}

function release(version: string): { out: string; dir: string } {
  const src = temp("src");
  mkdirSync(join(src, "apps"));
  writeFileSync(join(src, "apps", "x.ts"), `export const v = "${version}";\n`);
  execFileSync("git", ["init", "-q"], { cwd: src });
  execFileSync("git", ["add", "."], { cwd: src });
  const out = temp("release");
  return { out, ...stageRelease({ from: src, out, version, commit: "c", repository: "team/app" }) };
}

const loggedIn = { "auth status": { ok: true } };
const installed = { version: "0.2.0", repository: "team/app", data: "/d", files: { "a.ts": "h" } };

describe("versions", () => {
  it("compare numerically and come from plain x.y.z tags only", () => {
    expect(compareVersions("0.10.0", "0.9.9")).toBe(1);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("0.2.0", "0.2.1")).toBe(-1);
    expect(versionFromTag("v0.3.0")).toBe("0.3.0");
    expect(versionFromTag("nightly")).toBeNull();
  });

  it("each system gets its archive", () => {
    expect(assetName("linux")).toBe("ETHPS-linux.tar.gz");
    expect(assetName("darwin")).toBe("ETHPS-macos.zip");
    expect(assetName("win32")).toBe("ETHPS-windows.zip");
  });
});

describe("checkForUpdate (#163)", () => {
  it("finds a newer release", async () => {
    const { gh, calls } = fakeGh({ ...loggedIn, "release view": { ok: true, stdout: JSON.stringify({ tagName: "v0.3.0" }) } });
    const r = await checkForUpdate(copyWith(installed), gh);
    expect(r).toMatchObject({ ok: true, current: "0.2.0", latest: "0.3.0", newer: true, canInstall: true, page: "https://github.com/team/app/releases" });
    expect(calls[1]).toEqual(["release", "view", "--repo", "team/app", "--json", "tagName"]);
  });

  it("says when this is the latest, or when nothing is released yet", async () => {
    const same = fakeGh({ ...loggedIn, "release view": { ok: true, stdout: JSON.stringify({ tagName: "v0.2.0" }) } });
    expect(await checkForUpdate(copyWith(installed), same.gh)).toMatchObject({ newer: false, canInstall: false, text: "This is the latest version (0.2.0)." });
    const none = fakeGh({ ...loggedIn, "release view": { ok: false, stderr: "release not found" } });
    expect(await checkForUpdate(copyWith(installed), none.gh)).toMatchObject({ ok: true, newer: false, text: "No release has been published yet." });
  });

  it("without gh, or logged out, points to the Releases page and never asks for a token", async () => {
    const missing = await checkForUpdate(copyWith(installed), async () => null);
    expect(missing).toMatchObject({ ok: true, newer: null, canInstall: false });
    expect(missing.text).toContain("gh (GitHub's command-line tool) is not installed");
    expect(missing.text).toContain("https://github.com/team/app/releases");
    const out = fakeGh({ "auth status": { ok: false } });
    expect((await checkForUpdate(copyWith(installed), out.gh)).text).toContain("gh is not logged in");
    expect(out.calls).toHaveLength(1);
  });

  it("a clone, or a copy installed from one, is updated from the clone", async () => {
    expect((await checkForUpdate(temp("clone"), async () => null)).kind).toBe("clone");
    const fromClone = await checkForUpdate(copyWith({ ...installed, repository: "" }), async () => null);
    expect(fromClone).toMatchObject({ ok: false, canInstall: false });
    expect(fromClone.text).toContain("run ./ethps update in that clone");
  });
});

describe("installUpdate", () => {
  const newer = { ...loggedIn, "release view": { ok: true, stdout: JSON.stringify({ tagName: "v0.3.0" }) } };

  /** A gh whose download works; `extract` then puts the staged release where the real one would land. */
  const downloading = () => fakeGh({ ...newer, "release download": { ok: true } }).gh;

  it("downloads this system's archive and the manifest, checks both, and installs the unpacked version", async () => {
    const rel = release("0.3.0");
    const calls: string[][] = [];
    const base = downloading();
    const gh = async (args: string[]) => (calls.push(args), base(args));
    const installedFrom: string[] = [];
    const result = await installUpdate(copyWith(installed), {
      gh,
      platform: "linux",
      extract: async (_archive: string, dir: string) => (cpSync(rel.out, dir, { recursive: true }), true),
      install: async (folder: string) => (installedFrom.push(folder), true),
    });
    expect(result.ok).toBe(true);
    expect(result.text).toContain("ETHPS 0.3.0 is installed");
    expect(calls.find((a) => a[1] === "download")).toEqual(["release", "download", "v0.3.0", "--repo", "team/app", "--pattern", "ETHPS-linux.tar.gz", "--pattern", "manifest.json", "--dir", expect.any(String)]);
    expect(installedFrom).toHaveLength(1);
  });

  it("installs nothing when the archive does not match the release's manifest", async () => {
    const rel = release("0.3.0");
    let installs = 0;
    const result = await installUpdate(copyWith(installed), {
      gh: downloading(),
      extract: async (_archive: string, dir: string) => {
        cpSync(rel.out, dir, { recursive: true });
        writeFileSync(join(dir, "ETHPS", "apps", "x.ts"), "tampered();\n");
        return true;
      },
      install: async () => (installs++, true),
    });
    expect(result.ok).toBe(false);
    expect(result.text).toContain("does not match its release's manifest");
    expect(installs).toBe(0);
  });

  it("does nothing when there is no newer version, or the download fails", async () => {
    let installs = 0;
    const install = async () => (installs++, true);
    const latest = fakeGh({ ...loggedIn, "release view": { ok: true, stdout: JSON.stringify({ tagName: "v0.2.0" }) } });
    expect((await installUpdate(copyWith(installed), { gh: latest.gh, install })).text).toBe("This is the latest version (0.2.0).");
    const failing = fakeGh({ ...newer, "release download": { ok: false, stderr: "network" } });
    expect((await installUpdate(copyWith(installed), { gh: failing.gh, install })).text).toContain("could not be downloaded");
    expect(installs).toBe(0);
  });

  it("the manifest and the archive's marker must list the same files", () => {
    expect(sameFiles({ a: "1", b: "2" }, { b: "2", a: "1" })).toBe(true);
    expect(sameFiles({ a: "1" }, { a: "1", b: "2" })).toBe(false);
    expect(sameFiles({ a: "1" }, { a: "x" })).toBe(false);
    expect(sameFiles({}, {})).toBe(false);
  });
});
