/* global process */
/**
 * Finds MetaMask in the usual browser profiles. Best effort: browsers keep extensions in different
 * places on each system, so "not found" is a hint, never a reason to stop.
 *
 * Programs cannot install browser extensions (browsers block that on purpose), so when MetaMask is
 * missing `ethps setup` opens MetaMask's official download page, which links to the right store.
 */
import { existsSync, readdirSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";

/** MetaMask's id in the Chrome Web Store (Chrome, Chromium, Brave, Edge) and in the Edge Add-ons store. */
export const CHROME_STORE_ID = "nkbihfbeogaeaoehlefnkodbefgpgknn";
export const EDGE_STORE_ID = "ejbalbakoplchlghecdalmeeeajnimhm";
export const FIREFOX_ID = "webextension@metamask.io";
export const DOWNLOAD_URL = "https://metamask.io/download/";

/** Chromium-family "User Data" folders and Firefox profile folders for this system. */
export function browserDirs(os = platform(), home = homedir(), env = process.env) {
  if (os === "win32") {
    const local = env.LOCALAPPDATA ?? join(home, "AppData", "Local");
    const roaming = env.APPDATA ?? join(home, "AppData", "Roaming");
    return {
      chromium: [
        ["Chrome", join(local, "Google", "Chrome", "User Data")],
        ["Chromium", join(local, "Chromium", "User Data")],
        ["Brave", join(local, "BraveSoftware", "Brave-Browser", "User Data")],
        ["Edge", join(local, "Microsoft", "Edge", "User Data")],
      ],
      firefox: [join(roaming, "Mozilla", "Firefox", "Profiles")],
    };
  }
  if (os === "darwin") {
    const support = join(home, "Library", "Application Support");
    return {
      chromium: [
        ["Chrome", join(support, "Google", "Chrome")],
        ["Chromium", join(support, "Chromium")],
        ["Brave", join(support, "BraveSoftware", "Brave-Browser")],
        ["Edge", join(support, "Microsoft Edge")],
      ],
      firefox: [join(support, "Firefox", "Profiles")],
    };
  }
  const config = env.XDG_CONFIG_HOME ?? join(home, ".config");
  return {
    chromium: [
      ["Chrome", join(config, "google-chrome")],
      ["Chromium", join(config, "chromium")],
      ["Chromium", join(home, "snap", "chromium", "common", "chromium")],
      ["Brave", join(config, "BraveSoftware", "Brave-Browser")],
      ["Edge", join(config, "microsoft-edge")],
    ],
    firefox: [join(home, ".mozilla", "firefox"), join(home, "snap", "firefox", "common", ".mozilla", "firefox")],
  };
}

const subdirs = (dir) => {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(dir, d.name));
  } catch {
    return [];
  }
};

/** Browsers whose profile has MetaMask installed, such as ["Chrome", "Firefox"]. Empty when none was found. */
export function findMetaMask(dirs = browserDirs()) {
  const found = new Set();
  for (const [name, userData] of dirs.chromium) {
    for (const profile of subdirs(userData)) {
      if ([CHROME_STORE_ID, EDGE_STORE_ID].some((id) => existsSync(join(profile, "Extensions", id)))) found.add(name);
    }
  }
  for (const root of dirs.firefox) {
    for (const profile of subdirs(root)) {
      if (existsSync(join(profile, "extensions", `${FIREFOX_ID}.xpi`)) || existsSync(join(profile, "extensions", FIREFOX_ID))) found.add("Firefox");
    }
  }
  return [...found];
}
