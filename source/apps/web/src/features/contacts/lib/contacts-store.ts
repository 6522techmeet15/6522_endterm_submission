import { sanitizeContacts, type Contact } from "./contacts.js";
import type { AddressBook } from "#packages/core/permissions/index.js";
import { createChanges } from "../../../lib/utils.js";

/**
 * The user's contacts live in the SQLite database behind the local chat server (`/contacts`, one list
 * per network). The list is read once when the page starts and each change is sent at once. A list
 * the page could not read is never written over: until it is read, changes last until a reload.
 * Everything read from the database is checked again (`sanitizeContacts`).
 */

export interface ContactsRemote {
  load(network: string): Promise<{ saved: boolean; contacts: unknown }>;
  save(network: string, contacts: readonly Contact[]): Promise<void>;
}

export type ContactsStatus =
  | { readonly state: "checking" }
  | { readonly state: "saved" }
  | { readonly state: "unreachable" };

/** The chat server's /contacts endpoint, with the same token as /chat. */
export function httpContactsRemote(url: string, token: string, fetchImpl: typeof fetch = fetch): ContactsRemote {
  const at = (network: string) => `${url}?network=${encodeURIComponent(network)}`;
  const headers: Record<string, string> = token ? { "X-Chat-Token": token } : {};
  return {
    async load(network) {
      const response = await fetchImpl(at(network), { headers });
      // error-message-ok: caught by the sync; the Contacts line shows its own status
      if (!response.ok) throw new Error(`contacts database answered ${response.status}`);
      const body = (await response.json()) as { saved?: unknown; contacts?: unknown };
      return { saved: body.saved === true, contacts: body.contacts };
    },
    async save(network, contacts) {
      const response = await fetchImpl(at(network), {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ contacts: contacts.map((c) => ({ name: c.name, address: c.address })) }),
      });
      // error-message-ok: caught by the sync; the Contacts line shows its own status
      if (!response.ok) throw new Error(`contacts database answered ${response.status}`);
    },
  };
}

/** One list per network, so Anvil test contacts never appear on Sepolia. `seed` fills a network the database never saved. */
export function createContactStore(options: {
  readonly remote: ContactsRemote;
  readonly networkKey: string;
  readonly seed?: readonly Contact[];
  readonly reserved?: readonly string[];
  readonly onStatus?: (status: ContactsStatus) => void;
}) {
  const { remote, networkKey } = options;
  const reserved = options.reserved ?? [];
  const status = (s: ContactsStatus) => options.onStatus?.(s);
  let list: { contacts: Contact[]; dropped: number } = { contacts: [], dropped: 0 };
  let loaded = false;
  let version = 0;
  let queue: Promise<unknown> = Promise.resolve();

  return {
    /** The list as last read or changed. `dropped` counts saved entries that were malformed or duplicated. */
    load: () => list,
    /** Page start: reads this network's list from the database. */
    async sync(): Promise<void> {
      const seeded = sanitizeContacts(options.seed ?? [], reserved).contacts;
      status({ state: "checking" });
      try {
        const saved = await remote.load(networkKey);
        if (!saved.saved) await remote.save(networkKey, seeded);
        list = saved.saved ? sanitizeContacts(saved.contacts, reserved) : { contacts: seeded, dropped: 0 };
        loaded = true;
        status({ state: "saved" });
      } catch {
        status({ state: "unreachable" });
      }
    },
    /** Sends the list (checked again); false when it was not saved, so the change lasts until a reload. Only the newest list is sent. */
    save(contacts: readonly Contact[]): Promise<boolean> {
      list = { contacts: sanitizeContacts([...contacts], reserved).contacts, dropped: 0 };
      if (!loaded) return Promise.resolve(false);
      const mine = ++version;
      const run = queue.then(async () => {
        if (mine !== version) return true; // a newer change sends the newer list
        try {
          await remote.save(networkKey, list.contacts);
          status({ state: "saved" });
          return true;
        } catch {
          status({ state: "unreachable" });
          return false;
        }
      });
      queue = run;
      return run;
    },
  };
}

/**
 * The user's contacts, loaded at start whether or not the Contacts view is open: the address book the
 * controller, intent layer and tools share is filled from here (only user clicks change it).
 */
export function createContactsModel(store: Pick<ReturnType<typeof createContactStore>, "load" | "save">, book: AddressBook) {
  let contacts: readonly Contact[] = [];
  let dropped = 0;
  const changes = createChanges();
  const set = (next: readonly Contact[]) => {
    contacts = next;
    book.replace(next);
    changes.notify();
  };
  return {
    changes,
    list: (): readonly Contact[] => contacts,
    /** Saved entries that were unreadable or duplicated at the last load. */
    dropped: (): number => dropped,
    load(): void {
      const loaded = store.load();
      dropped = loaded.dropped;
      set(loaded.contacts);
    },
    /** False when the database did not save it: the change lasts until a reload. */
    save(next: readonly Contact[]): Promise<boolean> {
      const saved = store.save(next);
      set(next);
      return saved;
    },
  };
}
