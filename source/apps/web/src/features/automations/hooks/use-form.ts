import { useEffect, useState, type ChangeEvent, type FormEvent } from "react";
import type { Contact } from "@/lib/checks";
import { useChanges, useServices } from "@/providers/services-provider";

export type Problems<T> = Partial<Record<keyof T, string | null>>;

/**
 * A form's values with their problems. A problem shows once its field was left, or after a submit;
 * a submit with problems moves focus to the first one instead of going on.
 */
export function useCheckedForm<T extends Record<string, string>>(initial: T, check: (values: T) => Problems<T>) {
  const [values, setValues] = useState(initial);
  const [touched, setTouched] = useState<ReadonlySet<keyof T>>(new Set());
  const [submitted, setSubmitted] = useState(false);
  const problems = check(values);
  const shown = (k: keyof T): string | null => ((submitted || touched.has(k)) && problems[k]) || null;
  const set = (k: keyof T, value: string) => setValues((v) => ({ ...v, [k]: value }));
  const bind = (k: keyof T & string) => ({
    name: k,
    value: values[k],
    onChange: (e: ChangeEvent<HTMLInputElement | HTMLSelectElement>) => set(k, e.target.value),
    onBlur: () => setTouched((t) => new Set(t).add(k)),
  });
  const submit = (e: FormEvent<HTMLFormElement>, go: () => void) => {
    e.preventDefault();
    setSubmitted(true);
    const first = (Object.keys(problems) as (keyof T & string)[]).find((k) => problems[k]);
    if (first) return e.currentTarget.querySelector<HTMLElement>(`[name="${first}"]`)?.focus();
    go();
  };
  return { values, set, bind, shown, ok: !Object.values(problems).some(Boolean), submit };
}

/** Now, in ms, refreshed every `everyMs` (half a minute by default; null: not refreshed). */
export function useNow(everyMs: number | null = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (everyMs === null) return;
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}

/** The user's contacts, read again when they change. */
export function useContactList(): readonly Contact[] {
  const { contacts } = useServices();
  useChanges(contacts.changes);
  return contacts.list();
}

/** A saved contact's name for an address, or null: for display only, never to decide where money goes. */
export function useNameOf(): (address: string) => string | null {
  const list = useContactList();
  return (address) => list.find((c) => c.address.toLowerCase() === address.toLowerCase())?.name ?? null;
}
