/* global console, setTimeout */
/**
 * `ethps uninstall-page`: the uninstall in the browser, for people who never open a terminal. The
 * `Uninstall ETHPS` files of a download run it, as the `Install ETHPS` files run the setup page.
 *
 * It asks what `ethps uninstall` asks, with tick boxes, lists what will be removed, then runs the same
 * steps (uninstall.mjs) and shows a tick, or what to do by hand, for each. The same server, checks and
 * look as the setup page (setup-page.mjs): only this computer's browser, with this run's link, can use it.
 *
 * No dependencies: Node 22 or later.
 */
import { existsSync } from "node:fs";
import { ethpsHome } from "../../packages/shared/config/install.mjs";
import { localModelOnDisk } from "./components.mjs";
import { installedOllamaModels } from "./local-models.mjs";
import { readChoice } from "./config.mjs";
import { currentInstall, isDownload, isInstalledCopy } from "./install.mjs";
import { servePage, versionOf } from "./setup-page.mjs";
import { stopInstance } from "./start.mjs";
import { ROOT } from "./system.mjs";
import { DATA_PARTS, normalizeOptions, runUninstall, TOOL_LABELS, TOOLS, toolsPresent, uninstallSteps, zkapiWalletWarning } from "./uninstall.mjs";

/** The local model ETHPS downloaded, when it is still on disk. */
function localModel() {
  try {
    const name = readChoice("localModel");
    return name && localModelOnDisk(name) ? name : null;
  } catch {
    return null;
  }
}

/** Each Ollama model on this computer, the one ETHPS uses marked. Never removed unless ticked. */
function models() {
  try {
    const chosen = readChoice("localModel");
    return installedOllamaModels().map(({ name, sizeBytes }) => ({ name, sizeBytes, ethps: name === chosen || name === `${chosen}:latest` }));
  } catch {
    return [];
  }
}

/** The tools ETHPS installed for this user that are still there. */
function tools(home) {
  const has = toolsPresent(home);
  return TOOLS.filter((t) => has[t]).map((id) => ({ id, label: TOOL_LABELS[id] }));
}

/** What the page asks about: whether ETHPS is here at all, its version, the model and tools it installed. */
export function uninstallState(job, home = ethpsHome()) {
  const current = currentInstall(home);
  return {
    present: existsSync(home),
    installed: current ? { version: versionOf(current.path) } : null,
    model: localModel(),
    models: models(),
    tools: tools(home),
    data: Object.entries(DATA_PARTS).map(([id, label]) => ({ id, label })),
    // The zkAPI client's wallet goes with the settings: the page says so next to that box.
    zkapiWallet: zkapiWalletWarning(),
    kind: isDownload(ROOT) ? "download" : isInstalledCopy(ROOT) ? "installed" : "clone",
    root: ROOT,
    job,
  };
}

/** The page's choices, as `ethps uninstall` takes them: everything is kept unless ticked. */
const optionsFrom = (body) => normalizeOptions(body ?? {});

/** The API. Everything but `quit` has a default and is replaced in tests. */
export function uninstallRoutes({
  quit,
  state = uninstallState,
  steps = (options) => uninstallSteps(options),
  run = (options, onStep) => runUninstall(options, { stop: async () => (await stopInstance()) === 0 }, onStep),
}) {
  let job = null;
  const rows = (options) => steps(options).map((s) => ({ id: s.id, label: s.label }));
  return {
    "POST /api/state": async () => [200, state(job)],
    "POST /api/plan": async (body) => [200, { rows: rows(optionsFrom(body)) }],
    "POST /api/uninstall": (body) => {
      if (job?.running) return [409, { error: "BUSY", message: "ETHPS is still being removed. Wait for it to finish." }];
      if (job) return [409, { error: "DONE", message: "ETHPS is already uninstalled. Click Close." }];
      const options = optionsFrom(body);
      const kept = Object.keys(DATA_PARTS).filter((p) => !options[`remove${p[0].toUpperCase()}${p.slice(1)}`]);
      const current = { running: true, ok: null, kept: kept.map((p) => DATA_PARTS[p]), keepSettings: kept.length === 3, steps: rows(options).map((r) => ({ ...r, state: "todo", text: "" })) };
      job = current;
      const onStep = (id, stepState, text) => {
        const step = current.steps.find((s) => s.id === id);
        if (step) Object.assign(step, { state: stepState, text });
      };
      void run(options, onStep)
        .then((result) => Object.assign(current, { running: false, ok: result.ok, later: result.later?.join(" ") ?? null }))
        .catch((e) => {
          // error-message-ok: for the team; the page shows the plain message below
          console.error(`The uninstall stopped because of an unexpected problem: ${e instanceof Error ? e.stack : e}`);
          Object.assign(current, { running: false, ok: false, error: "The uninstall stopped because of an unexpected problem. Close this page, then double-click Uninstall ETHPS again: what was removed already is skipped." });
        });
      return [202, { accepted: true }];
    },
    "POST /api/quit": () => {
      setTimeout(quit, 100);
      return [200, { ok: true }];
    },
  };
}

/** `ethps uninstall-page`: serves the page, opens it, and waits until it is done. */
export function runUninstallPage() {
  return servePage({
    index: "uninstall.html",
    routes: (quit) => uninstallRoutes({ quit }),
    text: {
      opened: "The ETHPS uninstall is open in your browser.",
      keepOpen: "Keep this window open until ETHPS is removed.",
      closed: "The ETHPS uninstall page is closed.",
      idle: "The uninstall page was left unused for 30 minutes, so it closed. Nothing was removed unless you clicked Uninstall ETHPS. Double-click Uninstall ETHPS again to go on.",
    },
  });
}
