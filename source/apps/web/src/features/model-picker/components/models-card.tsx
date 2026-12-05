import { useEffect, useId, useRef, useState, type DragEvent, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cx } from "@/lib/utils";
import { useChanges, useChat, useServices } from "@/providers/services-provider";
import { DEFAULT_EFFORT, EFFORT_LABEL, EFFORTS, isKeyRoute, MAX_PINS, modelName, refKey, ROUTE_NAME, routeModels, sameRef, takesEffort, type CloudRoute, type Effort, type KeyRoute, type ModelRef } from "../lib/models";

const ROUTES = Object.keys(ROUTE_NAME) as CloudRoute[];

const gb = (bytes: number) => (bytes ? `${(bytes / 1e9).toFixed(bytes < 1e10 ? 1 : 0)} GB` : "");

/**
 * More models: the side card left of the chat. The menu's list at the top (drag to reorder), then every model this
 * computer can run, then the hosted ones by company with their effort. Choosing a model's name moves the open chat to
 * it; the pin puts it in the menu. The hosted models go through OpenRouter (with the user's key), the zkAPI client, a
 * company's own API (with the user's key for it), or for its Claude models in development, the Claude CLI: each
 * route's tab lists only the models it runs.
 */
export function ModelsCard() {
  const { models } = useServices();
  useChanges(models.changes);
  const open = models.card.open;

  useEffect(() => {
    if (!open) return;
    const esc = (e: globalThis.KeyboardEvent) => e.key === "Escape" && models.closeCard();
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [open, models]);

  return (
    // Its right edge sits 16px left of the 680px chat column, and follows the chat when the approval deck moves it.
    <aside
      aria-label="Models"
      inert={!open}
      className="pointer-events-none absolute inset-y-0 left-[max(16px,calc(50%_-_756px_+_var(--deck-shift,0px)))] w-[400px] transition-[left] duration-500 ease-(--ease-out)"
    >
      {/* It unfolds out of the chat's left edge: revealed from its right side leftwards, never crossing into the chat. */}
      <div
        className={cx(
          "h-full w-full pt-1 pb-5 transition-[clip-path,opacity] duration-500 ease-(--ease-out)",
          open ? "pointer-events-auto [clip-path:inset(-40px)]" : "opacity-0 [clip-path:inset(-40px_-40px_-40px_100%)]",
        )}
      >
        <section id="models-card" className="flex h-full flex-col overflow-hidden rounded-[30px] bg-sheet shadow-float">
          <div className="flex items-center justify-between px-[26px] pt-[22px] pb-2">
            <h2 className="font-display text-[20px]/6 font-semibold tracking-[-0.015em]">Models</h2>
            <Button label="Close" icon="x" variant="ghost" iconOnly data-action="close-models" onClick={() => models.closeCard()} />
          </div>
          {open && (
            <div className="grid min-h-0 flex-1 content-start gap-7 *:min-w-0 overflow-x-hidden overflow-y-auto px-[18px] pb-6 [scrollbar-width:none]">
              {models.error && (
                <p role="alert" className="px-2 text-[14px] text-coral">
                  {models.error}
                </p>
              )}
              <Pinned />
              <Local />
              <Cloud />
            </div>
          )}
        </section>
      </div>
    </aside>
  );
}

function Heading({ children, aside }: { children: ReactNode; aside?: ReactNode }) {
  return (
    <div className="flex min-h-9 items-center justify-between gap-3 px-2">
      <h3 className="text-[15px] font-semibold">{children}</h3>
      {aside}
    </div>
  );
}

/** The menu's list, in its order: drag a row, or use the arrow keys on its handle. */
function Pinned() {
  const { models } = useServices();
  const chat = useChat();
  const [dragged, setDragged] = useState<number | null>(null);
  const pins = models.pins;
  const names = useRouterNames();
  const move = (from: number, to: number) => models.movePin(from, to);
  const keys = (i: number) => (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    const to = i + (e.key === "ArrowUp" ? -1 : 1);
    move(i, to);
    requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(`[data-pin-handle="${to}"]`)?.focus());
  };
  return (
    <div>
      <Heading>In the menu</Heading>
      <ul className="grid gap-px *:min-w-0">
        {pins.map((p, i) => (
          <li
            key={refKey(p)}
            draggable
            onDragStart={(e: DragEvent) => {
              setDragged(i);
              e.dataTransfer.effectAllowed = "move";
            }}
            onDragOver={(e) => dragged !== null && e.preventDefault()}
            onDrop={() => dragged !== null && move(dragged, i)}
            onDragEnd={() => setDragged(null)}
            data-pinned={refKey(p)}
            className={cx("group flex items-center gap-1 rounded-xl py-1 pr-1 pl-0.5 hover:bg-well", dragged === i && "opacity-40")}
          >
            <button
              type="button"
              data-pin-handle={i}
              aria-label={`Move ${modelName(p, names)}: up and down arrows`}
              onKeyDown={keys(i)}
              className="grid size-8 cursor-grab place-items-center rounded-lg text-ink-3 hover:text-ink"
            >
              <Icon name="grip" className="size-4" />
            </button>
            <UseButton target={p} names={names} current={sameRef(p, chat.model)} />
            <PinButton target={p} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function Local() {
  const { models } = useServices();
  const chat = useChat();
  const local = models.catalog?.local;
  const entries = models.local;
  const names = useRouterNames();
  // The ethps.toml model, when the lists above do not have it: a running OpenAI-compatible server, or an Ollama
  // model this computer's Ollama does not list.
  const fallback = models.defaultRef;
  const extra = fallback && ((fallback.kind === "app" && fallback.local) || (fallback.kind === "local" && !entries.some((e) => sameRef(e.ref, fallback)))) ? fallback : null;
  if (!local) return null;
  const missing = local.ollama === "missing";
  return (
    <div>
      <Heading>On this computer</Heading>
      {missing && !extra && entries.every((e) => !e.usable) && <p className="px-2 pb-2 text-[14px] text-ink-2">Install Ollama from ollama.com to run models on this computer.</p>}
      {!missing && local.ollamaModels.length === 0 && <p className="px-2 pb-2 text-[14px] text-ink-2">No models yet. Get one with: ollama pull qwen3:8b</p>}
      <ul className="grid gap-px *:min-w-0">
        {extra && (
          <li data-local={refKey(extra)} className="flex items-center gap-1 rounded-xl py-1 pr-1 pl-1 hover:bg-well">
            <UseButton target={extra} names={names} current={sameRef(extra, chat.model)} sub="Default model" />
            <PinButton target={extra} />
          </li>
        )}
        {entries.map((e) => {
          const think = models.settings.think[refKey(e.ref)] === true;
          return (
            <li key={refKey(e.ref)} data-local={refKey(e.ref)} className="flex items-center gap-1 rounded-xl py-1 pr-1 pl-1 hover:bg-well">
              <UseButton target={e.ref} names={names} current={sameRef(e.ref, chat.model)} disabled={!e.usable} sub={e.usable ? gb(e.size) : "Needs llama-server"} />
              {e.usable && (
                <Select
                  label={`Thinking for ${modelName(e.ref)}`}
                  value={think ? "on" : "off"}
                  options={[
                    ["off", "No thinking"],
                    ["on", "Thinking"],
                  ]}
                  onChange={(v) => models.setThink(e.ref, v === "on")}
                />
              )}
              {e.usable && <PinButton target={e.ref} />}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function Cloud() {
  const { models } = useServices();
  const chat = useChat();
  const names = useRouterNames();
  const route = models.settings.route;
  const zkapi = models.catalog?.cloud.zkapi;
  const groups = routeModels(route, models.catalog, models.settings.added);
  const row = (id: string, removable: boolean) => {
    const target: ModelRef = { kind: "cloud", id };
    // OpenRouter's answer about the id matters only on its own route.
    const known = route === "openrouter" ? models.router[id] : undefined;
    const effort = models.settings.effort[refKey(target)] ?? DEFAULT_EFFORT;
    return (
      <li key={id} data-cloud={id} className="group flex items-center gap-1 rounded-xl py-1 pr-1 pl-1 hover:bg-well">
        <UseButton target={target} names={names} current={sameRef(target, chat.model)} disabled={known === null} sub={known === null ? "Not on OpenRouter" : undefined} />
        {known !== null && (known?.reasoning ?? true) && takesEffort(route) && (
          <Select label={`Effort for ${modelName(target, names)}`} value={effort} options={EFFORTS.map((e) => [e, EFFORT_LABEL[e]] as const)} onChange={(v) => models.setEffort(target, v as Effort)} />
        )}
        {known !== null && <PinButton target={target} />}
        {removable && (
          <Button
            label={`Remove ${modelName(target, names)}`}
            icon="x"
            variant="ghost"
            iconOnly
            className="size-8 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
            onClick={() => models.removeAdded(id)}
          />
        )}
      </li>
    );
  };
  return (
    <div className="grid gap-3 border-t border-hair pt-5 *:min-w-0">
      <Heading>Cloud</Heading>
      <div className="grid gap-3 px-2">
        <div className="flex items-center justify-between gap-3 text-[14px] text-ink-2">
          Cloud models through
          <RouteSelect value={route} onChange={(r) => models.setRoute(r)} />
        </div>
        {isKeyRoute(route) ? (
          <KeyField key={route} route={route} />
        ) : route === "claude_cli" ? (
          <p className="text-[14px] text-ink-2">For development only. Try not to use higher models than Haiku, the system prompt is a lot of tokens.</p>
        ) : zkapi !== "ok" ? (
          <p className="text-[14px] text-ink-2">Start the zkAPI client on this computer to use cloud models through it.</p>
        ) : (
          groups.length === 0 && <p className="text-[14px] text-ink-2">The zkAPI client lists no models yet.</p>
        )}
      </div>
      <div className="grid *:min-w-0">
        {groups.map((g, i) => (
          <div key={g.company} className={cx("py-2", i > 0 && "border-t border-hair")}>
            <p className="px-2 pb-1 text-[13px] text-ink-3">{g.company}</p>
            <ul className="grid gap-px *:min-w-0">{g.ids.map((id) => row(id, g.added && id !== models.configuredCloud))}</ul>
          </div>
        ))}
      </div>
      {route === "openrouter" && <AddModel />}
    </div>
  );
}

/** The route's API key: typed once, checked with its company, saved in .env on this computer and never shown again. */
function KeyField({ route }: { route: KeyRoute }) {
  const { models } = useServices();
  const saved = models.catalog?.cloud.keys?.[route] ?? false;
  const name = `${ROUTE_NAME[route]} API key`;
  const [replacing, setReplacing] = useState(false);
  const [key, setKey] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const focus = models.card.focus === "key";
  useEffect(() => {
    if (focus) input.current?.focus();
  }, [focus]);
  if (saved && !replacing)
    return (
      <div className="flex items-center justify-between gap-3 text-[14px]">
        <span className="flex items-center gap-2 text-ink-2">
          <Icon name="key" className="size-4" />
          Your {ROUTE_NAME[route]} key is saved
        </span>
        <Button label="Replace" variant="ghost" size="sm" onClick={() => setReplacing(true)} />
      </div>
    );
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    const problem = await models.saveKey(key);
    setBusy(false);
    setError(problem ?? "");
    if (!problem) {
      setKey("");
      setReplacing(false);
    }
  };
  return (
    <form id={`${route}-key`} className="grid gap-2" onSubmit={(e) => void submit(e)}>
      <div className="flex gap-2">
        <input
          ref={input}
          type="password"
          aria-label={name}
          placeholder={name}
          autoComplete="off"
          spellCheck={false}
          value={key}
          onChange={(e) => setKey(e.target.value)}
          className="h-10 min-w-0 flex-1 rounded-full bg-well px-4 text-[14.5px] outline-none placeholder:text-ink-3 focus:shadow-[0_0_0_2px_var(--color-jade)]"
        />
        <Button type="submit" label={busy ? "Checking…" : "Save"} variant="primary" size="sm" disabled={busy || !key.trim()} />
      </div>
      {error && (
        <p role="alert" className="text-[13.5px] text-coral">
          {error}
        </p>
      )}
    </form>
  );
}

/** Any model OpenRouter has, by its id; OpenRouter is asked whether it exists before it is added. */
function AddModel() {
  const { models } = useServices();
  const [adding, setAdding] = useState(false);
  const [id, setId] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  if (!adding) return <Button label="Add a model" icon="plus" variant="ghost" size="sm" className="justify-self-start" data-action="add-model" onClick={() => setAdding(true)} />;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    const problem = await models.addModel(id);
    setBusy(false);
    setError(problem ?? "");
    if (!problem) {
      setId("");
      setAdding(false);
    }
  };
  return (
    <form id="add-model" className="grid gap-2 px-2" onSubmit={(e) => void submit(e)}>
      <div className="flex gap-2">
        <input
          autoFocus
          aria-label="OpenRouter model id"
          placeholder="vendor/model, as on openrouter.ai"
          autoComplete="off"
          spellCheck={false}
          value={id}
          onChange={(e) => setId(e.target.value)}
          onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), setAdding(false))}
          className="h-10 min-w-0 flex-1 rounded-full bg-well px-4 text-[14.5px] outline-none placeholder:text-ink-3 focus:shadow-[0_0_0_2px_var(--color-jade)]"
        />
        <Button type="submit" label={busy ? "Checking…" : "Add"} variant="primary" size="sm" disabled={busy || !id.trim()} />
      </div>
      {error && (
        <p role="alert" className="text-[13.5px] text-coral">
          {error}
        </p>
      )}
    </form>
  );
}

/** A model's name: choosing it moves the open chat to the model. */
function UseButton({ target, names, current, disabled, sub }: { target: ModelRef; names: Record<string, string>; current: boolean; disabled?: boolean; sub?: string | undefined }) {
  const { models } = useServices();
  const chat = useChat();
  const loading = sameRef(models.loading, target);
  return (
    <button
      type="button"
      aria-pressed={current}
      disabled={disabled || chat.busy || !!models.loading}
      title={current ? "This chat uses it" : "Use in this chat"}
      onClick={() => void models.choose(target, (pick) => chat.setModel(pick))}
      className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[14.5px] disabled:cursor-default disabled:text-ink-3"
    >
      <span className={cx("truncate", loading && "animate-pulse")}>{modelName(target, names)}</span>
      {sub && <span className="shrink-0 text-[13px] text-ink-3">{sub}</span>}
      {current && <Icon name="check" className="size-4 shrink-0" />}
    </button>
  );
}

function PinButton({ target }: { target: ModelRef }) {
  const { models } = useServices();
  const pinned = models.pins.some((p) => sameRef(p, target));
  const full = !pinned && models.pins.length >= MAX_PINS;
  return (
    <button
      type="button"
      aria-pressed={pinned}
      aria-label={pinned ? `Take ${modelName(target)} out of the menu` : `Put ${modelName(target)} in the menu`}
      title={full ? `The menu holds ${MAX_PINS} models. Take one out first.` : pinned ? "In the menu" : "Put in the menu"}
      disabled={full}
      onClick={() => models.togglePin(target)}
      className={cx("grid size-8 shrink-0 place-items-center rounded-lg transition-colors hover:text-ink disabled:opacity-35", pinned ? "text-ink" : "text-ink-3")}
    >
      <Icon name={pinned ? "pinFill" : "pin"} className="size-4" />
    </button>
  );
}

/** How cloud models are reached: a button naming the route, opening the list of routes (a native list cannot be styled). */
function RouteSelect({ value, onChange }: { value: CloudRoute; onChange: (route: CloudRoute) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();
  const trigger = () => ref.current?.querySelector<HTMLButtonElement>("[aria-haspopup]");

  useEffect(() => {
    if (!open) return;
    ref.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
    const outside = (e: MouseEvent) => ref.current?.contains(e.target as Node) || setOpen(false);
    document.addEventListener("mousedown", outside);
    return () => document.removeEventListener("mousedown", outside);
  }, [open]);

  const close = () => {
    setOpen(false);
    trigger()?.focus();
  };
  const keys = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!open) return;
    if (e.key === "Escape") {
      e.stopPropagation();
      close();
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const all = [...(ref.current?.querySelectorAll<HTMLButtonElement>("[role=option]") ?? [])];
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    all[(at + (e.key === "ArrowDown" ? 1 : all.length - 1)) % all.length]?.focus();
  };

  return (
    <div ref={ref} className="relative" onKeyDown={keys}>
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={`Cloud models through: ${ROUTE_NAME[value]}`}
        onClick={() => setOpen(!open)}
        className="flex h-9 items-center gap-2 rounded-full bg-well pr-3 pl-4 text-[14px] font-medium text-ink transition-colors hover:bg-hair"
      >
        {ROUTE_NAME[value]}
        <Icon name="caretDown" className={cx("size-3.5 text-ink-3 transition-transform", open && "rotate-180")} />
      </button>
      {open && (
        <div id={id} role="listbox" aria-label="Cloud models through" className="absolute top-full right-0 z-30 mt-1.5 grid w-48 animate-rise gap-px rounded-[18px] bg-sheet p-1.5 shadow-float">
          {ROUTES.map((r) => (
            <button
              key={r}
              type="button"
              role="option"
              aria-selected={r === value}
              onClick={() => (onChange(r), close())}
              className={cx("flex items-center justify-between rounded-[10px] px-2.5 py-2 text-left text-[14.5px] outline-none hover:bg-well focus-visible:bg-well", r === value ? "font-medium text-ink" : "text-ink-2")}
            >
              {ROUTE_NAME[r]}
              {r === value && <Icon name="check" className="size-4" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function Select<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: readonly (readonly [T, string])[]; onChange: (value: T) => void }) {
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value as T)}
      className="h-8 shrink-0 cursor-pointer rounded-full bg-transparent px-2 text-[13.5px] text-ink-2 outline-none hover:bg-sheet focus-visible:bg-sheet"
    >
      {options.map(([v, text]) => (
        <option key={v} value={v}>
          {text}
        </option>
      ))}
    </select>
  );
}

function useRouterNames(): Record<string, string> {
  const { models } = useServices();
  return Object.fromEntries(Object.entries(models.router).flatMap(([k, v]) => (v ? [[k, v.name]] : [])));
}
