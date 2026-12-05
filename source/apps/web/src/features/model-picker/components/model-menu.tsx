import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Icon } from "@/components/ui/icon";
import { Switch } from "@/components/ui/switch";
import { cx } from "@/lib/utils";
import { useChanges, useChat, useServices } from "@/providers/services-provider";
import { EFFORT_LABEL, EFFORTS, modelName, pickOf, refKey, refOf, ROUTE_NAME, routeRuns, sameRef, takesEffort, type Effort, type ModelPick, type ModelRef } from "../lib/models";

/**
 * The model button in the chat box and its menu: the pinned models, this chat's effort (hosted) or thinking (local),
 * and More models (the side card). Picking a model moves only the open chat. A hosted model the route chosen now
 * cannot run stays listed (a pin is kept across routes) but cannot be picked, and the button says so for the chat's
 * own model, which is not sent anywhere else (models.ts hostedPick). `forNewChat`: Home's box
 * over the Chat tab's chat, which shows the model a new chat starts on (Home leaves that chat before a pick lands).
 */
export function ModelMenu({ forNewChat = false }: { forNewChat?: boolean }) {
  const chat = useChat();
  const { models } = useServices();
  useChanges(models.changes);
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"models" | "effort">("models");
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();
  const pick = forNewChat ? chat.newChatPick : chat.modelPick;
  const current = forNewChat ? (refOf(pick) ?? refOf(models.catalog?.default)) : chat.model;
  const loading = models.loading;

  const close = () => {
    setOpen(false);
    setView("models");
  };

  useEffect(() => {
    if (!open) return;
    void models.refresh(); // a model pulled with Ollama a moment ago shows up
    const outside = (e: MouseEvent) => {
      if (ref.current?.contains(e.target as Node)) return;
      setOpen(false);
      setView("models");
    };
    document.addEventListener("mousedown", outside);
    return () => document.removeEventListener("mousedown", outside);
  }, [open, models]);

  // An added OpenRouter id is named by OpenRouter: ask now, not only when the More models card opens.
  const unnamed = [current, ...models.pins].filter((p): p is ModelRef & { kind: "cloud" } => p?.kind === "cloud" && modelName(p, names(models.router)) === p.id).map((p) => p.id);
  const unnamedKey = unnamed.join(" ");
  useEffect(() => {
    if (unnamedKey) void models.checkCloud(unnamedKey.split(" "));
  }, [unnamedKey, models]);

  useEffect(() => {
    if (open) ref.current?.querySelector<HTMLButtonElement>("[role=menuitemradio][aria-checked=true]:not(:disabled), [role=menuitem], [role=menuitemradio]:not(:disabled)")?.focus();
  }, [open, view]);

  const choose = (target: ModelRef) => {
    close();
    void models.choose(target, (pick) => chat.setModel(pick));
  };
  // This chat's pick, or the app-wide model's as a pick: changing its effort gives the chat its own.
  const base: ModelPick | null = pick ?? (current ? pickOf(current, models.settings) : null);
  const setPick = (change: Partial<ModelPick>) => base && chat.setModel({ ...base, ...change });
  // A hosted model's effort, kept for it and sent on the route chosen now (a chat picked on the Claude CLI has none).
  const setEffort = (e: Effort) => {
    if (current?.kind !== "cloud") return;
    models.setEffort(current, e);
    const pick = pickOf(current, models.settings);
    if (pick) chat.setModel(pick);
  };

  const keys = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape" && open) {
      e.stopPropagation();
      close();
      ref.current?.querySelector<HTMLButtonElement>("[aria-haspopup]")?.focus();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const all = [...(ref.current?.querySelectorAll<HTMLElement>("[role^=menuitem]:not(:disabled)") ?? [])];
    const at = all.indexOf(document.activeElement as HTMLElement);
    all[(at + (e.key === "ArrowDown" ? 1 : all.length - 1)) % all.length]?.focus();
  };

  const pins = models.pins;
  // The ethps.toml model is always one click away (a hosted one is an added or listed model instead, like any other),
  // and a model picked from More models without pinning it still shows: both at the top.
  const fallback = models.defaultRef?.kind === "cloud" ? null : models.defaultRef;
  const once = (r: ModelRef | null, i: number, all: readonly (ModelRef | null)[]) => !!r && all.findIndex((o) => sameRef(o, r)) === i;
  const listed = [...[fallback, current].filter((r, i, all): r is ModelRef => once(r, i, all) && !pins.some((p) => sameRef(p, r))), ...pins];
  const route = models.settings.route;
  const notOnRoute = (r: ModelRef) => r.kind === "cloud" && !routeRuns(route, r.id, models.catalog);
  const unavailable = `Not on ${ROUTE_NAME[route]}`;
  // Only the chat's own pick goes by the route chosen now: without one, the chat runs on the app-wide model
  // (ethps.toml [model]), whatever the route, so the button says nothing about the route then.
  const currentOff = !!pick && !!current && notOnRoute(current);
  const label = loading ? `Loading ${modelName(loading, names(models.router))}…` : current ? modelName(current, names(models.router)) : "Model";
  const effort = current?.kind === "cloud" && takesEffort(route) && !currentOff ? (base?.effort ?? "low") : null;

  return (
    <div ref={ref} className="relative shrink-0" onKeyDown={keys}>
      <button
        id="model-button"
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={`Model: ${label}${currentOff ? `, ${unavailable}` : ""}. Change it for this chat`}
        disabled={chat.busy || !!loading}
        onClick={() => (open ? close() : setOpen(true))}
        className="flex h-11 max-w-[220px] items-center gap-1.5 rounded-full px-3 text-[14.5px] text-ink-2 transition-colors hover:bg-well hover:text-ink disabled:cursor-default disabled:hover:bg-transparent"
      >
        <span className={cx("truncate", loading && "animate-pulse")}>{label}</span>
        {!loading && currentOff && <span className="shrink-0 text-coral">{unavailable}</span>}
        {!loading && effort && effort !== "low" && <span className="text-ink-3">{EFFORT_LABEL[effort]}</span>}
        {!loading && <Icon name="caretDown" className="size-3.5 shrink-0 text-ink-3" />}
      </button>
      {open && (
        <div id={id} role="menu" aria-label="Models" className="absolute right-0 bottom-[calc(100%+10px)] z-30 grid w-[300px] animate-rise gap-px rounded-[20px] bg-sheet p-1.5 shadow-float">
          {view === "effort" ? (
            <>
              <Row role="menuitem" onClick={() => setView("models")} lead={<Icon name="caretRight" className="size-3.5 rotate-180 text-ink-3" />}>
                Effort
              </Row>
              <Rule />
              {EFFORTS.map((e) => (
                <Row key={e} role="menuitemradio" checked={effort === e} onClick={() => (setEffort(e), close())} data-effort={e}>
                  {EFFORT_LABEL[e]}
                </Row>
              ))}
            </>
          ) : (
            <>
              {listed.map((p) => (
                <Row
                  key={refKey(p)}
                  role="menuitemradio"
                  checked={sameRef(p, current)}
                  disabled={notOnRoute(p)}
                  onClick={() => choose(p)}
                  trail={notOnRoute(p) ? <span className="shrink-0 text-[13px] text-ink-3">{unavailable}</span> : undefined}
                  data-model={refKey(p)}
                >
                  {modelName(p, names(models.router))}
                </Row>
              ))}
              <Rule />
              {effort && (
                <Row role="menuitem" onClick={() => setView("effort")} trail={<Trail text={EFFORT_LABEL[effort]} />}>
                  Effort
                </Row>
              )}
              {current?.kind === "local" && (
                <div className="flex items-center justify-between rounded-xl px-3 py-1.5 text-[14.5px]">
                  <span>Thinking</span>
                  <Switch on={base?.think === true} label="Thinking" onClick={() => setPick({ think: base?.think !== true })} />
                </div>
              )}
              <Row
                role="menuitem"
                data-action="more-models"
                onClick={() => {
                  close();
                  models.openCard();
                }}
                trail={<Icon name="caretRight" className="size-3.5 text-ink-3" />}
              >
                More models
              </Row>
            </>
          )}
        </div>
      )}
    </div>
  );
}

const names = (router: Readonly<Record<string, { name: string } | null>>): Record<string, string> => Object.fromEntries(Object.entries(router).flatMap(([k, v]) => (v ? [[k, v.name]] : [])));

const Rule = () => <hr className="mx-3 my-1 border-hair" />;

const Trail = ({ text }: { text: string }) => (
  <span className="flex items-center gap-1.5 text-ink-3">
    {text}
    <Icon name="caretRight" className="size-3.5" />
  </span>
);

function Row({
  role,
  checked,
  disabled,
  onClick,
  lead,
  trail,
  children,
  ...data
}: {
  role: "menuitem" | "menuitemradio";
  checked?: boolean;
  disabled?: boolean;
  onClick: () => void;
  lead?: ReactNode;
  trail?: ReactNode;
  children: ReactNode;
} & Record<`data-${string}`, string>) {
  return (
    <button
      type="button"
      role={role}
      {...(role === "menuitemradio" ? { "aria-checked": !!checked } : {})}
      disabled={disabled}
      onClick={onClick}
      className="flex items-center gap-2 rounded-xl px-3 py-2 text-left text-[14.5px] outline-none hover:bg-well focus-visible:bg-well disabled:cursor-default disabled:text-ink-3 disabled:hover:bg-transparent"
      {...data}
    >
      {lead}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {trail ?? (checked && <Icon name="check" className="size-4 shrink-0 text-ink" />)}
    </button>
  );
}
