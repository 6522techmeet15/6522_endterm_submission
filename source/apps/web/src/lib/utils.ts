

/**
 * Clickjacking guard. The page must never run inside another site's frame: that site could lay a
 * decoy over the "Approve and open MetaMask" button. The HTTP headers in vite.config.ts stop
 * framing where the server sends them; this check also covers a host that does not.
 */

/** True when this page is shown inside a frame (comparing window objects works across origins). */
export function isFramed(win: { readonly self: unknown; readonly top: unknown }): boolean {
  try {
    return win.top !== win.self;
  } catch {
    return true; // a browser that refuses to answer is treated as framed
  }
}

export const FRAMED_MESSAGE =
  "This page cannot be used inside another website. Open it directly in its own browser tab.";

/** localStorage's part the page uses: the saved values (ServerStorage), sessionStorage and stand-ins in tests. */
export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const cx = (...classes: (string | false | null | undefined)[]): string => classes.filter(Boolean).join(" ");

/** Meaning carried by colour. "accent" marks something in progress; the others are semantic. */
export type Tone = "neutral" | "positive" | "caution" | "negative" | "accent";

/** Where one step of a multi-step process stands (the transfer card's progress row). */
export type StepStatus = "done" | "current" | "failed" | "todo";

export interface Step {
  readonly label: string;
  readonly status: StepStatus;
}

/**
 * Two hues for an address's orb, from a hash of every character: a lookalike that shares the first and
 * last characters still gets other colours. Null when it is not hex.
 */
export function orbHues(address: string): [number, number] | null {
  const hex = address.toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]+$/.test(hex)) return null;
  let h = 0x811c9dc5;
  for (let i = 0; i < hex.length; i++) h = Math.imul(h ^ hex.charCodeAt(i), 0x01000193) >>> 0;
  const first = h % 360;
  return [first, (first + 40 + ((h >>> 12) % 160)) % 360];
}

/** A "something changed" signal for useSyncExternalStore: the snapshot is a counter bumped on each change. */
export function createChanges() {
  let version = 0;
  const listeners = new Set<() => void>();
  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    version: (): number => version,
    notify(): void {
      version++;
      for (const listener of listeners) listener();
    },
  };
}

export type Changes = ReturnType<typeof createChanges>;

export type NoticeTone = "info" | "warning" | "error";
export type Toast = { readonly id: number; readonly text: string; readonly tone: NoticeTone };
export const MAX_TOASTS = 3;
export const TOAST_MS = 6000;

/**
 * The page's notices about the app itself (wallet, settings, storage), shown as toasts on whatever page is open,
 * never written into a chat. Info and warnings go after TOAST_MS; errors stay until closed.
 */
export function createToasts() {
  let shown: readonly Toast[] = [];
  let nextId = 1;
  const changes = createChanges();
  const dismiss = (id: number): void => {
    if (!shown.some((t) => t.id === id)) return;
    shown = shown.filter((t) => t.id !== id);
    changes.notify();
  };
  return {
    changes,
    list: (): readonly Toast[] => shown,
    push(text: string, tone: NoticeTone = "info"): void {
      const toast = { id: nextId++, text, tone };
      // The same text again replaces the old toast; past MAX_TOASTS the oldest goes, an error last.
      let next = [...shown.filter((t) => t.text !== text), toast];
      while (next.length > MAX_TOASTS) {
        const drop = next.find((t) => t.tone !== "error") ?? next[0]!;
        next = next.filter((t) => t !== drop);
      }
      shown = next;
      changes.notify();
      if (tone !== "error") setTimeout(() => dismiss(toast.id), TOAST_MS);
    },
    dismiss,
  };
}

export type Toasts = ReturnType<typeof createToasts>;

/**
 * Scrolls to the first element `selector` finds once it exists (a page may still be loading), and opens the
 * <details> row it sits in. Gives up after `ms`.
 */
export function reveal(selector: string, ms = 3000): void {
  const until = Date.now() + ms;
  const look = () => {
    const el = document.querySelector<HTMLElement>(selector);
    if (!el) {
      if (Date.now() < until) setTimeout(look, 100);
      return;
    }
    const row = el.closest("details") ?? (el instanceof HTMLDetailsElement ? el : null);
    if (row) row.open = true;
    (row ?? el).scrollIntoView({ block: "center", behavior: "smooth" });
  };
  look();
}
