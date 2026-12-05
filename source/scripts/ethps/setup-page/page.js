/* global document, location, fetch, navigator */
// What the setup page (setup.js) and the uninstall page (uninstall.js) share: building elements, calling
// their server's API, and the list of steps with a mark for each. Plain JavaScript: it runs before the
// app's packages are installed, and after they are removed. Text only goes in through textContent.

export const token = location.hash.slice(1);

const MARKS = { ok: "✓", done: "✓", todo: "·", running: "…", manual: "!", failed: "✗", cancelled: "–" };

/** Builds an element: el("p", { className: "x" }, "text", child). `dataset` and `attrs` are set one by one. */
export function el(tag, { dataset = {}, attrs = {}, ...props } = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  Object.assign(node.dataset, dataset);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  for (const child of children.flat()) if (child !== null && child !== undefined && child !== false) node.append(child);
  return node;
}

/** POSTs to the page's server with this run's token: { ok, status, json }, status 0 when it is gone. */
export async function api(path, body = {}) {
  try {
    const r = await fetch(`/api/${path}`, { method: "POST", headers: { "X-Control-Token": token, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { ok: r.ok, status: r.status, json: await r.json().catch(() => ({})) };
  } catch {
    return { ok: false, status: 0, json: {} };
  }
}

/** Replaces the page's content: its title, then `nodes`. */
export function show(title, ...nodes) {
  document.querySelector("main").replaceChildren(el("h1", {}, title), ...nodes);
}

/** One option: a round mark, its label, and a hint shown once it is chosen (setup.css). */
export function choice(type, name, value, label, hint, checked, extra) {
  const input = el("input", { type, name, value, checked });
  return el("label", { className: "choice" }, input, el("span", {}, el("strong", {}, label), extra, el("span", { className: "hint" }, hint)));
}

/** The steps, one row each: a mark, the label and the word for its state (`stateText`), what to do, progress. */
export function stepList(steps, stateText = {}) {
  return el(
    "ul",
    { className: "steps" },
    steps.map((s) =>
      el(
        "li",
        { className: `state-${s.state}`, dataset: { step: s.id, state: s.state } },
        el("span", { className: "mark", attrs: { "aria-hidden": "true" } }, MARKS[s.state] ?? "·"),
        el("span", {}, s.label, el("span", { className: "hint" }, s.optional && s.state === "todo" ? "optional" : stateText[s.state] ?? "")),
        s.text && (s.state === "failed" || s.state === "manual" || s.state === "ok" || s.state === "running" || s.state === "done") ? el("span", { className: "fix" }, s.text) : null,
        // The running step's latest output line is its progress (a model download prints its own).
        s.state === "running" && s.log?.length ? el("span", { className: "progress" }, s.log[s.log.length - 1]) : null,
        s.state === "failed" && s.log?.length ? output(s.log) : null,
      ),
    ),
  );
}

/** A failed step's last output lines, folded, with a button that copies them (for asking for help). */
function output(lines) {
  const text = lines.join("\n");
  const copy = el(
    "button",
    {
      type: "button",
      onclick: async () => {
        try {
          await navigator.clipboard.writeText(text);
          copy.textContent = "Copied";
        } catch {
          copy.textContent = "Select the text above to copy it";
        }
      },
    },
    "Copy",
  );
  return el("details", { className: "output", open: true }, el("summary", {}, "What the installer said last"), el("pre", {}, text), copy);
}
