/* global setTimeout */
// The ETHPS uninstall page, served by `ethps uninstall-page` (scripts/ethps/uninstall-page.mjs), which the
// Uninstall ETHPS files of a download run. It asks what `ethps uninstall` asks, shows what will go, then
// runs the same steps (uninstall.mjs) and shows a tick, or what to do by hand, for each.
import { api, choice, el, show as showPage, stepList, token } from "./page.js";

const STATE_TEXT = { running: "removing…", manual: "do this by hand" };
const show = (...nodes) => showPage("Uninstall ETHPS", ...nodes);
const broken = () => show(el("p", { className: "error" }, "That did not work. Check the window this page was opened from."));

function stopped() {
  show(el("p", { className: "error" }, "The uninstall window was closed, so this page no longer works. Double-click Uninstall ETHPS again: what was removed already is skipped."));
}

/** The Close button: the server stops, and with it the window this page was opened from. */
function closeButton(primary) {
  return el(
    "button",
    {
      className: primary ? "primary" : "",
      onclick: async () => {
        await api("quit");
        show(el("p", { className: "lead" }, "You can close this tab."));
      },
    },
    "Close",
  );
}

/* ------------------------------------------------------------------ the questions */

function form(state) {
  // Only what is on this computer is asked about, and nothing is removed unless ticked.
  const gb = (bytes) => `${(bytes / 1e9).toFixed(1)} GB`;
  const DATA_HINTS = {
    settings: "Your choices, saved API keys, private words and logs.",
    contacts: "The names and addresses you saved.",
    chats: "Past chats, the activity list and the text of documents you shared.",
  };
  const group = (legend, hint, rows) => (rows.length ? el("fieldset", {}, el("legend", {}, legend), hint ? el("p", { className: "hint" }, hint) : null, rows) : null);
  const options = el(
    "div",
    {},
    group(
      "Remove your data",
      "Anything not ticked is kept: installing ETHPS again picks it up.",
      state.data.map((d) => choice("checkbox", "data", d.id, d.label, [DATA_HINTS[d.id] ?? "", d.id === "settings" ? (state.zkapiWallet ?? "") : ""].filter(Boolean).join(" "), false)),
    ),
    group(
      "Remove Ollama models",
      "Ollama and other apps that use these lose them too.",
      (state.models ?? []).map((m) => choice("checkbox", "model", m.name, m.name, `${gb(m.sizeBytes)}${m.ethps ? ", the one ETHPS uses" : ""}`, false)),
    ),
    group(
      "Remove tools ETHPS installed",
      "Only the copies ETHPS installed for you, never ones you installed yourself.",
      (state.tools ?? []).map((t) => choice("checkbox", "tool", t.id, t.label, "", false)),
    ),
  );
  // Folded, as the setup page's plan sits behind a button: the Uninstall button stays in view.
  const plan = el("details", { className: "fold" }, el("summary", {}, "See what will be removed"));
  const message = el("p", { className: "error", attrs: { role: "alert" } });
  const ticked = (name) => [...options.querySelectorAll(`input[name=${name}]:checked`)].map((i) => i.value);
  const chosen = () => {
    const data = ticked("data");
    return { removeSettings: data.includes("settings"), removeContacts: data.includes("contacts"), removeChats: data.includes("chats"), removeModels: ticked("model"), removeTools: ticked("tool") };
  };
  const refresh = async () => {
    const r = await api("plan", chosen());
    if (!r.ok) return r.status === 0 ? stopped() : broken();
    plan.replaceChildren(el("summary", {}, "See what will be removed"), stepList(r.json.rows.map((row) => ({ ...row, state: "todo" }))));
  };
  options.addEventListener("change", refresh);
  const go = el(
    "button",
    {
      className: "danger",
      onclick: async () => {
        message.textContent = "";
        go.disabled = true;
        const r = await api("uninstall", chosen());
        if (!r.ok) {
          go.disabled = false;
          return void (message.textContent = r.json.message ?? "That did not work. Check the window this page was opened from.");
        }
        progress();
      },
    },
    "Uninstall ETHPS",
  );
  show(
    el(
      "p",
      { className: "lead" },
      `${state.installed?.version ? `ETHPS ${state.installed.version} is on this computer. ` : ""}This removes the installed copy, the ETHPS icon, and ETHPS from Claude Code, Codex and Claude Desktop.`,
    ),
    options,
    plan,
    message,
    el("div", { className: "buttons" }, go, closeButton(false)),
  );
  void refresh();
}

/* ------------------------------------------------------------------ progress and the end */

async function progress() {
  const r = await api("state");
  if (!r.ok) return stopped();
  const state = r.json;
  const job = state.job;
  if (!job) return form(state);
  if (job.running) {
    show(
      el("p", { className: "lead" }, "Removing the installed copies can take a few minutes. Keep this page and its window open."),
      el("section", {}, el("h2", {}, "Removing ETHPS…"), stepList(job.steps, STATE_TEXT)),
    );
    return void setTimeout(progress, 1000);
  }
  // The outcome first: what is left to do by hand (if anything), then what to know; the done steps folded.
  const manual = job.steps.filter((s) => s.state === "manual");
  const done = job.steps.filter((s) => s.state !== "manual");
  const notes = [
    job.error ? el("p", { className: "error" }, job.error) : null,
    el("p", {}, job.kept?.length ? `Kept, for installing ETHPS again: ${job.kept.join("; ").toLowerCase()}.` : "Your settings, contacts and chat history are removed."),
    job.later ? el("p", {}, job.later) : null,
    el("p", {}, "Claude Code, Codex and Claude Desktop stop offering ETHPS's tools once you restart them."),
    state.kind === "download"
      ? el("p", {}, "You can now delete the unpacked ETHPS folder and the file you downloaded.")
      : state.kind === "clone"
        ? el("p", {}, `This folder was left alone: ${state.root}. Delete it yourself if you no longer need it.`)
        : null,
  ];
  show(
    el(
      "section",
      { className: "notice" },
      el("h2", {}, job.error ? "The uninstall stopped" : manual.length ? "ETHPS is uninstalled, except for these" : "ETHPS is uninstalled"),
      manual.length ? stepList(manual, STATE_TEXT) : null,
      notes,
    ),
    el("details", { className: "fold" }, el("summary", {}, job.error ? "What was done" : "What was removed"), stepList(done, STATE_TEXT)),
    el("div", { className: "buttons" }, closeButton(true)),
  );
}

/* ------------------------------------------------------------------ start */

async function begin() {
  if (!token) return show(el("p", { className: "error" }, "This address is missing its key. Open the full address printed in the Uninstall ETHPS window."));
  const r = await api("state");
  if (r.status === 403) return show(el("p", { className: "error" }, "This address is not the one Uninstall ETHPS made. Open the address printed in its window."));
  if (!r.ok) return stopped();
  const state = r.json;
  if (state.job) return progress();
  if (!state.present) return show(el("p", { className: "lead" }, "ETHPS is not installed on this computer, so there is nothing to remove."), el("div", { className: "buttons" }, closeButton(true)));
  form(state);
}

void begin();
