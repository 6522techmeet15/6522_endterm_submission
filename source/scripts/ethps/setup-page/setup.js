/* global setTimeout */
// The ETHPS setup page (#164), served by `ethps setup-page` (scripts/ethps/setup-page.mjs). Plain
// JavaScript: it runs before the app's packages are installed. Text only goes in through textContent.
import { api, choice, el, show as showPage, stepList as steps, token } from "./page.js";

const USE_HINTS = {
  claude: "Claude Code is the assistant. ETHPS adds its wallet tools to it (about 300 MB).",
  codex: "Codex is the assistant.",
  desktop: "The Claude app's chat is the assistant.",
  chat: "ETHPS's own chat page. It needs a model: a local one, or a hosted one with an API key.",
};
const NETWORK_TITLES = { sepolia: "Sepolia (public test network)", anvil: "Local test chain (Anvil)" };
const NETWORK_HINTS = {
  sepolia: "Real test network with free test ETH (from a faucet). Nothing here costs real money.",
  anvil: "Fake ETH on this computer only. Works offline. Downloads Foundry (about 140 MB).",
};
/** Plain names for the model choices (#326); the server's own text is the hint under each. */
const MODEL_TITLES = {
  ollama: "Local model (private)",
  openrouter: "OpenRouter (hosted)",
  anthropic: "Anthropic Claude (hosted)",
  openai: "OpenAI GPT (hosted)",
  gemini: "Google Gemini (hosted)",
  zkapi: "zkAPI on Sepolia (hosted, paid privately)",
};
const MODEL_HINTS = {
  ollama: "Runs on this computer: nothing leaves it. Needs about 8 GB of memory (RAM) and a 5–7 GB download.",
  openrouter: "Fast, needs an API key. Your messages go to OpenRouter: use test data only.",
  anthropic: "Fast, needs an API key. Your messages go to Anthropic: use test data only.",
  openai: "Fast, needs an API key. Your messages go to OpenAI: use test data only.",
  gemini: "Fast, needs an API key (free tier available). Your messages go to Google: use test data only.",
  zkapi: "No account or API key: a deposit of Sepolia test ETH pays OpenRouter without naming you. Needs zkAPI's access password, and gh logged in (gh auth login) to download its client. Your messages go to OpenRouter: use test data only.",
};
const KEY_LINKS = {
  openrouter: "https://openrouter.ai/keys",
  anthropic: "https://console.anthropic.com/settings/keys",
  openai: "https://platform.openai.com/api-keys",
  gemini: "https://aistudio.google.com/apikey",
};
/** Optional settings (#326): [env name, title, hint, link, chat only]. */
const EXTRAS = [
  ["ETHERSCAN_API_KEY", "Etherscan API key", "Lets the assistant read an account's history. Free.", "https://etherscan.io/apidashboard", true],
  ["SAFE_BROWSING_API_KEY", "Google Safe Browsing key", "Checks links you type in the chat against Google's list of bad sites.", "https://developers.google.com/safe-browsing/v4/get-started", true],
  ["LLM_PROXY_URL", "Another proxy for hosted models and links", "Only for a proxy other than Tor on this computer (the question above): socks5h://… or https://…. Set here, it replaces the answer above.", "", true],
  ["VITE_RPC_URL", "Your own RPC address", "Only if your node's address holds an API key. Leave empty otherwise.", "", false],
];
const STATE_TEXT = { ok: "already there", done: "done", todo: "to install", running: "installing…", manual: "do this by hand", failed: "stopped here", cancelled: "cancelled" };
const stepList = (list) => steps(list, STATE_TEXT);
const show = (...nodes) => showPage("Install ETHPS", ...nodes);

function stopped() {
  show(el("p", { className: "error" }, "The setup window was closed, so this page no longer works. Double-click Install ETHPS again: it is safe, and everything already installed is skipped."));
}

/* ------------------------------------------------------------------ the questions */

/** `note`: why the form is shown again (a missing zkAPI password, from the upgrade screen). */
function form(state, answers = {}, note = "") {
  const saved = answers.uses ? answers : state.saved ?? {};
  const uses = new Set(saved.uses ?? (state.found.claude ? ["claude"] : state.found.codex ? ["codex"] : ["chat"]));
  const useBox = el(
    "fieldset",
    {},
    el("legend", {}, "How will you use ETHPS? Choose one or more."),
    state.uses.map((u) =>
      choice("checkbox", "use", u.id, u.label.charAt(0).toUpperCase() + u.label.slice(1), USE_HINTS[u.id] ?? "", uses.has(u.id), state.found[u.id] ? el("span", { className: "found" }, "found on this computer") : null),
    ),
  );
  const networkBox = el(
    "fieldset",
    {},
    el("legend", {}, "Network"),
    state.networks.map((n) => choice("radio", "network", n, NETWORK_TITLES[n] ?? n, NETWORK_HINTS[n] ?? "", (saved.network ?? "sepolia") === n)),
  );
  const keyInput = el("input", { type: "password", id: "api-key", autocomplete: "off", spellcheck: false, placeholder: "Saved on this computer only, never shown again" });
  const keyLink = el("a", { target: "_blank", rel: "noopener noreferrer" }, "Get an API key ↗");
  const keyField = el("label", { className: "field" }, el("span", { className: "field-title" }, el("strong", { id: "key-label" }, "API key"), keyLink), keyInput);
  // zkAPI on Sepolia: ETHPS installs its client; the shared access password is asked once (zkapi-client.mjs). Without it
  // the client does not start, so it is required like an API key, right under the choice (#510).
  const zkapiInput = el("input", { type: "password", id: "zkapi-password", autocomplete: "off", spellcheck: false, placeholder: "Saved on this computer only, never shown again" });
  const zkapiField = el(
    "label",
    { className: "field" },
    el("span", { className: "field-title" }, el("strong", { id: "zkapi-label" }, "zkAPI Sepolia access password")),
    zkapiInput,
    el("span", { className: "hint" }, "zkAPI's Sepolia deployment asks for a shared access password: without it the zkAPI chat does not work. After setup, fund the client's deposit in Settings > zkAPI with Sepolia test ETH (never mainnet ETH)."),
  );
  const chatBox = el(
    "fieldset",
    { id: "chat-options" },
    el("legend", {}, "The chat page"),
    // Every model, here as in the terminal (#484). zkAPI: ETHPS installs its client where zkapi-bundle.json has a build;
    // elsewhere it needs the user's own client running, and its step says so.
    // On Windows zkAPI shows, greyed out, with why; a saved zkAPI choice becomes the local model (#580).
    state.models.map((m) => {
      const off = m.id === "zkapi" ? state.zkapi?.unavailable : "";
      const pick = saved.model === "zkapi" && state.zkapi?.unavailable ? "ollama" : saved.model ?? "ollama";
      const row = choice("radio", "model", m.id, MODEL_TITLES[m.id] ?? m.id, off || (MODEL_HINTS[m.id] ?? m.label), pick === m.id);
      row.querySelector("input").disabled = Boolean(off);
      return row;
    }),
    keyField,
    zkapiField,
  );
  // Ollama models already on this computer (#464): picking one skips the download.
  const gb = (bytes) => `${(bytes / 1e9).toFixed(1)} GB`;
  const have = state.localModels ?? [];
  const preferred = saved.localModel ?? (have.some((m) => m.name === state.defaultLocalModel) ? state.defaultLocalModel : "");
  const localPick = el(
    "select",
    { id: "local-model" },
    have.some((m) => m.name === state.defaultLocalModel) ? null : el("option", { value: "" }, `${state.defaultLocalModel} (download, about 5 GB)`),
    have.map((m) => el("option", { value: m.name }, `${m.name} (already on this computer, ${gb(m.sizeBytes)})`)),
  );
  localPick.value = preferred;
  const localField = el(
    "label",
    { className: "field" },
    el("span", { className: "field-title" }, el("strong", {}, "Which local model")),
    localPick,
    el("span", { className: "hint" }, `Models already in Ollama need no download. ${state.defaultLocalModel} is the one ETHPS is tested with; others may follow instructions less well.`),
  );
  localField.hidden = have.length === 0;
  chatBox.insertBefore(localField, keyField);
  const extraInputs = {};
  const extraBox = el(
    "details",
    { className: "extras" },
    el("summary", {}, "Optional settings"),
    el("p", { className: "hint" }, "All optional. Leave a field empty to keep it as it is."),
    EXTRAS.map(([name, title, hint, link, chatOnly]) => {
      const input = el("input", { type: name.endsWith("_KEY") ? "password" : "text", autocomplete: "off", spellcheck: false, placeholder: state.extras?.[name] ? "saved (type to replace)" : "" });
      extraInputs[name] = input;
      return el(
        "label",
        { className: "field", dataset: { chatOnly: chatOnly ? "yes" : "" } },
        el("span", { className: "field-title" }, el("strong", {}, title), link ? el("a", { href: link, target: "_blank", rel: "noopener noreferrer" }, "get one ↗") : null),
        input,
        el("span", { className: "hint" }, hint),
      );
    }),
  );
  // Tor (#511): asked plainly instead of only through the proxy field in the optional settings.
  const torStatus = el("p", { className: "hint", id: "tor-status" });
  const torBox = el(
    "fieldset",
    { id: "tor-options" },
    el("legend", {}, "Hide your internet address?"),
    choice("radio", "tor", "direct", "No, connect directly", "Simplest. AI services, websites you share and the network's servers see this computer's internet address.", !state.extras?.LLM_PROXY_URL),
    choice("radio", "tor", "tor", "Yes, through Tor", "Messages to hosted models, wallet reads and link checks go through Tor. Tor must be installed and running (or Tor Browser open). Slower.", Boolean(state.extras?.LLM_PROXY_URL)),
    torStatus,
    el("button", { type: "button", id: "tor-check", onclick: () => void checkTor() }, "Check for Tor"),
  );
  const checkTor = async () => {
    torStatus.textContent = "Looking for Tor…";
    const r = await api("tor");
    const found = r.ok ? r.json.found ?? [] : [];
    torStatus.textContent = found.length
      ? `Tor is running (port ${found[0]}${found[0] === 9150 ? ", Tor Browser: keep it open while you use ETHPS" : ""}).`
      : "Tor is not running on this computer. Install Tor from torproject.org and start it, or open Tor Browser, then click Check for Tor.";
  };
  const plan = el("section", { id: "plan", hidden: true });
  const message = el("p", { className: "error", attrs: { role: "alert" } });
  const answersNow = () => ({
    uses: [...useBox.querySelectorAll("input:checked")].map((i) => i.value),
    network: networkBox.querySelector("input:checked")?.value,
    model: chatBox.querySelector("input[name=model]:checked")?.value,
    localModel: localPick.value || undefined,
    tor: torBox.querySelector("input[name=tor]:checked")?.value,
    documents: true, // the document reader is always set up with chat (#512)
  });
  const refresh = () => {
    const a = answersNow();
    chatBox.hidden = !a.uses.includes("chat");
    torBox.hidden = !a.uses.includes("chat");
    torBox.querySelector("#tor-check").hidden = a.tor !== "tor";
    if (a.tor !== "tor") torStatus.textContent = "";
    const needs = state.keys[a.model] !== undefined;
    keyField.hidden = !needs;
    zkapiField.hidden = a.model !== "zkapi" || !state.zkapi?.supported;
    zkapiField.querySelector("#zkapi-label").textContent = state.zkapi?.passwordSaved ? "zkAPI Sepolia access password (saved; paste one only to replace it)" : "zkAPI Sepolia access password (required)";
    localField.hidden = have.length === 0 || a.model !== "ollama";
    const name = MODEL_TITLES[a.model]?.replace(/ \(.*\)$/, "") ?? a.model;
    keyField.querySelector("#key-label").textContent = state.keys[a.model] ? `${name} API key (saved; paste one only to replace it)` : `${name} API key`;
    keyLink.href = KEY_LINKS[a.model] ?? "";
    keyLink.hidden = !KEY_LINKS[a.model];
    for (const field of extraBox.querySelectorAll("[data-chat-only=yes]")) field.hidden = !a.uses.includes("chat");
    plan.hidden = true;
  };
  for (const box of [useBox, networkBox, chatBox, torBox]) box.addEventListener("change", refresh);
  torBox.addEventListener("change", () => torBox.querySelector("input[name=tor]:checked")?.value === "tor" && void checkTor());
  const zkapiNeeded = () => !zkapiField.hidden && !state.zkapi?.passwordSaved;
  // Choosing zkAPI puts the cursor in its password field, so the field is not missed.
  chatBox.addEventListener("change", (e) => {
    if (e.target.name === "model" && e.target.value === "zkapi" && zkapiNeeded()) zkapiInput.focus();
  });

  const showPlan = async () => {
    message.textContent = "";
    const r = await api("plan", answersNow());
    if (!r.ok) return void (message.textContent = r.json.message ?? "That did not work. Check the window this page was opened from.");
    const mb = r.json.rows.reduce((sum, row) => sum + (row.downloadMb ?? 0), 0);
    const size = mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${Math.max(mb, 10)} MB`;
    const minutes = Math.max(2, Math.round(mb / 300)); // about 5 MB/s, plus unpacking
    plan.replaceChildren(
      el("h2", {}, "What will be set up"),
      el("p", { className: "lead" }, mb ? `About ${size} to download, roughly ${minutes} minutes or more depending on your connection. Keep the computer on and connected.` : "Almost nothing to download."),
      stepList(r.json.rows.map((row) => ({ ...row, state: row.ok ? "ok" : "todo", text: row.detail }))),
    );
    plan.hidden = false;
  };
  const install = async () => {
    message.textContent = "";
    const a = answersNow();
    const extras = Object.fromEntries(Object.entries(extraInputs).map(([name, input]) => [name, input.value.trim()]));
    if (zkapiNeeded() && !zkapiInput.value.trim()) {
      message.textContent = "zkAPI needs its Sepolia access password: paste it in the password field under the model choices. Without it the zkAPI chat cannot work.";
      return void zkapiInput.focus();
    }
    const r = await api("install", { ...a, apiKey: keyInput.value.trim(), zkapiPassword: zkapiInput.value.trim(), extras });
    keyInput.value = "";
    zkapiInput.value = "";
    for (const input of Object.values(extraInputs)) input.value = "";
    if (r.json?.error === "PASSWORD_NEEDED") zkapiInput.focus();
    if (!r.ok) return void (message.textContent = r.json.message ?? "That did not work. Check the window this page was opened from.");
    progress(a);
  };
  show(
    el("p", { className: "lead" }, `Version ${state.version ?? ""}. Answer a few questions; ETHPS then installs only what you need.`),
    // gh fetches the chat models and the zkAPI client from the repository's release (models.mjs, zkapi-client.mjs).
    el("p", { className: "lead" }, "Before you start: install gh (https://cli.github.com) and run gh auth login in a terminal, with an account that can open this repository. Setup downloads the chat page's models and the zkAPI client with it."),
    useBox,
    networkBox,
    chatBox,
    torBox,
    extraBox,
    plan,
    message,
    el("div", { className: "buttons" }, el("button", { onclick: showPlan }, "See what will be installed"), el("button", { className: "primary", onclick: install }, "Install")),
  );
  refresh();
  if (note) {
    message.textContent = note;
    if (zkapiNeeded()) zkapiInput.focus();
  }
}

/* ------------------------------------------------------------------ progress and the end */

async function progress(answers) {
  const r = await api("state");
  if (!r.ok) return stopped();
  const job = r.json.job;
  if (!job) return form(r.json, answers);
  const heading = job.running ? "Setting up…" : job.ok ? "ETHPS is set up" : job.cancelled ? "Setup cancelled" : "Setup stopped";
  const list = el("section", {}, el("h2", {}, heading), stepList(job.steps));
  if (job.running) {
    const cancel = el("button", { onclick: async () => {
      cancel.disabled = true;
      cancel.textContent = "Cancelling…";
      await api("cancel");
    } }, "Cancel");
    show(
      el("p", { className: "lead" }, "Big downloads (a local model is about 5 GB) can take a while. Keep this page and its window open. A step that loses the internet is tried again by itself."),
      list,
      el("div", { className: "buttons" }, cancel),
    );
    return void setTimeout(() => progress(answers), 1000);
  }
  if (!job.ok) {
    const failed = job.steps.find((s) => s.state === "failed");
    // The failed step already says what went wrong and what to do: this only says what Try again does.
    const why = job.cancelled
      ? "Setup was cancelled. Everything finished before it is kept and skipped next time."
      : job.error ?? (failed ? "Do what the stopped step says, then click Try again: everything before it is done and is skipped." : "Setup did not finish.");
    return show(
      list,
      el("p", { className: failed && !job.error && !job.cancelled ? "lead" : "error" }, why),
      el("div", { className: "buttons" }, el("button", { className: "primary", onclick: () => form(r.json, answers) }, "Try again")),
    );
  }
  const open = el("button", { className: "primary", onclick: async () => {
    open.disabled = true;
    await api("open");
    open.textContent = "Opening… (about a minute the first time)";
  } }, "Open ETHPS");
  show(
    list,
    el(
      "section",
      { className: "notice" },
      el("h2", {}, "Next"),
      el("ul", {}, job.afters.map((a) => el("li", {}, a))),
      job.chat ? el("p", {}, "Next time, start ETHPS with the ETHPS icon on your desktop or in the app menu.") : null,
      job.claude
        ? el("p", {}, "The first time Claude Code uses the wallet, it asks whether to allow ETHPS's tools. Allowing them is safe: a payment still waits for your approval in the ETHPS page and in your wallet.")
        : null,
      job.download ? el("p", {}, "ETHPS now runs from its own installed copy, so you can delete the unpacked ETHPS folder and the downloaded file (keep it only to uninstall by double-clicking).") : null,
    ),
    job.wallet ? walletChecklist(job.wallet) : null,
    el(
      "div",
      { className: "buttons" },
      job.chat ? open : null,
      el("button", { onclick: async () => {
        await api("quit");
        show(el("p", {}, "Setup is closed. You can close this tab."));
      } }, "Close setup"),
    ),
  );
}

/** "Connect your wallet" (#329): what is left to do in the wallet, for the chosen network. */
function walletChecklist(wallet) {
  const local = wallet.network === "anvil";
  const items = [
    wallet.found
      ? el("li", {}, "MetaMask is in your browser. (Rabby, Coinbase Wallet and other browser wallets work too.)")
      : el("li", {}, "Add a wallet extension to your browser: ", el("a", { href: wallet.download, target: "_blank", rel: "noopener noreferrer" }, "get MetaMask ↗"), " (or Rabby, Coinbase Wallet…). Browsers don't let programs add extensions for you."),
    el("li", {}, "In the wallet, make a new account just for testing, with no real money in it."),
    el("li", {}, "Open ETHPS and click Connect wallet. If the wallet is on another network, click Switch network when the app asks."),
    local
      ? el("li", {}, "On the local chain, click Fund my wallet in the app for 100 fake ETH. No key to import.")
      : el("li", {}, "Get free Sepolia test ETH for your wallet's address from a ", el("a", { href: "https://cloud.google.com/application/web3/faucet/ethereum/sepolia", target: "_blank", rel: "noopener noreferrer" }, "faucet ↗"), "."),
  ];
  return el("section", { className: "notice" }, el("h2", {}, "Connect your wallet"), el("ol", {}, items));
}

/* ------------------------------------------------------------------ start */

function upgrade(state) {
  const start = async () => {
    const r = await api("install", { upgrade: true });
    // The saved choices are zkAPI, and its password is not saved yet: the form asks for it.
    if (r.json?.error === "PASSWORD_NEEDED") return form(state, state.saved, r.json.message);
    if (!r.ok) return show(el("p", { className: "error" }, r.json.message ?? "That did not work."));
    progress(state.saved);
  };
  const same = state.existing.version === state.version;
  const labels = state.saved.uses.map((id) => state.uses.find((u) => u.id === id)?.label ?? id).join(", ");
  const network = { sepolia: "Sepolia", anvil: "the local test chain" }[state.saved.network] ?? state.saved.network;
  const choices = `the same choices (${labels}, on ${network})`;
  // The last setup stopped before the end: say so, rather than "already installed".
  const unfinished = !state.finished;
  show(
    el("p", { className: "lead" }, `Version ${state.version ?? ""}.`),
    el(
      "section",
      { className: "notice" },
      el("h2", {}, unfinished ? "The last setup did not finish" : `ETHPS ${state.existing.version ?? ""} is already installed`),
      el(
        "p",
        {},
        unfinished && same
          ? `Finish it with ${choices}? Everything already done is skipped. Or change your choices, for example to a hosted model.`
          : same
            ? `Set it up again with ${choices}? That repairs anything missing. Your settings and contacts are kept.`
            : `Upgrade it to ${state.version} with ${choices}? Your settings and contacts are kept, and the version you have now is kept for going back.`,
      ),
      el(
        "div",
        { className: "buttons" },
        el("button", { className: "primary", onclick: start }, unfinished && same ? "Finish setup" : same ? "Set up again" : `Upgrade to ${state.version}`),
        el("button", { onclick: () => form(state) }, "Change my choices"),
      ),
    ),
  );
}

async function begin() {
  if (!token) return show(el("p", { className: "error" }, "This address is missing its key. Open the full address printed in the ETHPS setup window."));
  const r = await api("state");
  if (r.status === 403) return show(el("p", { className: "error" }, "This address is not the one ETHPS setup made. Open the address printed in its window."));
  if (!r.ok) return stopped();
  const state = r.json;
  if (state.job) return progress();
  if (state.existing && state.saved && state.existing.version !== null) return upgrade(state);
  form(state);
}

void begin();
