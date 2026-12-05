import { describe, expect, it, vi } from "vitest";
import type { Address } from "../../../../../../packages/core/wallet/types.js";
import type { Contact } from "@/features/contacts/lib/contacts";
import { createContactsModel, createContactStore, httpContactsRemote, type ContactsRemote, type ContactsStatus } from "@/features/contacts/lib/contacts-store";
import { AddressBook } from "../../../../../../packages/core/permissions/index.js";

const RAHUL: Contact = { name: "Rahul", address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address };
const PRIYA: Contact = { name: "Priya", address: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as Address };
const ASHA: Contact = { name: "Asha", address: "0x90F79bf6EB2c4f870365E785982E1f101E93b906" as Address };

/** A database with one list per network that can be switched off, like a stopped chat server. */
function fakeDb(initial: Record<string, unknown[]> = {}) {
  const lists = new Map<string, unknown[]>(Object.entries(initial));
  const db = {
    up: true,
    saves: 0,
    lists,
    remote: {
      async load(network: string) {
        if (!db.up) throw new Error("down");
        return { saved: lists.has(network), contacts: lists.get(network) ?? [] };
      },
      async save(network: string, contacts: readonly Contact[]) {
        if (!db.up) throw new Error("down");
        db.saves++;
        lists.set(network, contacts.map((c) => ({ ...c })));
      },
    } satisfies ContactsRemote,
  };
  return db;
}

function setup(db: ReturnType<typeof fakeDb>, networkKey = "anvil", seed: Contact[] = []) {
  const statuses: ContactsStatus[] = [];
  const store = createContactStore({ remote: db.remote, networkKey, seed, onStatus: (s) => statuses.push(s) });
  return { store, statuses };
}

const names = (list: readonly unknown[] | undefined) => (list as Contact[]).map((c) => c.name);

describe("createContactStore", () => {
  it("reads the database's list for this network; another network has its own", async () => {
    const db = fakeDb({ anvil: [PRIYA, ASHA], sepolia: [RAHUL] });
    const { store, statuses } = setup(db);
    expect(store.load().contacts).toEqual([]); // nothing until the database answered
    await store.sync();
    expect(names(store.load().contacts)).toEqual(["Priya", "Asha"]);
    expect(statuses).toEqual([{ state: "checking" }, { state: "saved" }]);
  });

  it("seeds a network the database never saved, once", async () => {
    const db = fakeDb();
    const first = setup(db, "anvil", [RAHUL, PRIYA]).store;
    await first.sync();
    expect(names(db.lists.get("anvil"))).toEqual(["Rahul", "Priya"]);
    expect(await first.save([RAHUL])).toBe(true); // the user removed Priya
    const reload = setup(db, "anvil", [RAHUL, PRIYA]).store;
    await reload.sync();
    expect(names(reload.load().contacts)).toEqual(["Rahul"]);
  });

  it("checks what the database returns: bad entries are dropped and counted", async () => {
    const db = fakeDb({ anvil: [RAHUL, { name: "Bad", address: "0x70997970c51812dc3a010c7d01b50e0d17dc79c8" }, { name: "x" }, "junk"] });
    const { store } = setup(db);
    await store.sync();
    expect(store.load()).toEqual({ contacts: [RAHUL], dropped: 3 });
  });

  it("an emptied list stays empty", async () => {
    const db = fakeDb({ anvil: [RAHUL, PRIYA] });
    const { store } = setup(db);
    await store.sync();
    expect(await store.save([])).toBe(true);
    expect(db.lists.get("anvil")).toEqual([]);
  });

  it("sends only checked contacts", async () => {
    const db = fakeDb({ anvil: [] });
    const { store } = setup(db);
    await store.sync();
    await store.save([RAHUL, { name: "x\u202egnp.exe", address: ASHA.address }]);
    expect(names(db.lists.get("anvil"))).toEqual(["Rahul"]);
  });

  it("a list it could not read is never written over: changes last until a reload", async () => {
    const db = fakeDb({ anvil: [RAHUL, PRIYA] });
    db.up = false;
    const { store, statuses } = setup(db);
    await store.sync();
    expect(statuses.at(-1)).toEqual({ state: "unreachable" });
    db.up = true; // back, but this page never read the list
    expect(await store.save([ASHA])).toBe(false);
    expect(names(store.load().contacts)).toEqual(["Asha"]);
    expect(names(db.lists.get("anvil"))).toEqual(["Rahul", "Priya"]);
    expect(db.saves).toBe(0);
  });

  it("a save the database refuses says so", async () => {
    const db = fakeDb({ anvil: [RAHUL] });
    const { store, statuses } = setup(db);
    await store.sync();
    db.up = false;
    expect(await store.save([])).toBe(false);
    expect(statuses.at(-1)).toEqual({ state: "unreachable" });
  });

  it("sends only the newest list when changes come quickly", async () => {
    const db = fakeDb({ anvil: [] });
    const { store } = setup(db);
    await store.sync();
    void store.save([RAHUL]);
    void store.save([RAHUL, PRIYA]);
    await store.save([PRIYA]);
    expect(names(db.lists.get("anvil"))).toEqual(["Priya"]);
    expect(db.saves).toBeLessThanOrEqual(2);
  });
});

describe("httpContactsRemote", () => {
  it("sends the token, the network and only name and address", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      calls.push({ url, ...(init ? { init } : {}) });
      return new Response(JSON.stringify({ saved: true, contacts: [RAHUL] }), { status: 200 });
    }) as unknown as typeof fetch;
    const remote = httpContactsRemote("http://127.0.0.1:8000/contacts", "tok-0123456789abcdef", fakeFetch);
    expect(await remote.load("anvil")).toEqual({ saved: true, contacts: [RAHUL] });
    await remote.save("anvil", [{ ...RAHUL, extra: 1 } as Contact]);
    expect(calls[0]!.url).toBe("http://127.0.0.1:8000/contacts?network=anvil");
    expect((calls[0]!.init?.headers as Record<string, string>)["X-Chat-Token"]).toBe("tok-0123456789abcdef");
    expect(calls[1]!.init?.method).toBe("POST");
    expect(JSON.parse(calls[1]!.init?.body as string)).toEqual({ contacts: [{ name: "Rahul", address: RAHUL.address }] });
  });

  it("treats a refused request as a failure", async () => {
    const fakeFetch = (async () => new Response("{}", { status: 403 })) as unknown as typeof fetch;
    const remote = httpContactsRemote("http://127.0.0.1:8000/contacts", "t", fakeFetch);
    await expect(remote.load("anvil")).rejects.toThrow("403");
    await expect(remote.save("anvil", [])).rejects.toThrow("403");
  });
});

it("fills the shared address book on load and on every save, with or without a Contacts screen", async () => {
  const store = { load: () => ({ contacts: [RAHUL], dropped: 1 }), save: vi.fn(async () => false) };
  const book = new AddressBook([]);
  const model = createContactsModel(store, book);
  const listener = vi.fn();
  model.changes.subscribe(listener);

  model.load();
  expect(book.entries().map((e) => e.name)).toEqual(["Rahul"]);
  expect(model.dropped()).toBe(1);

  const next = [RAHUL, PRIYA];
  expect(await model.save(next)).toBe(false);
  expect(store.save).toHaveBeenCalledWith(next);
  expect(book.entries().map((e) => e.name)).toEqual(["Rahul", "Priya"]);
  expect(model.list()).toBe(next);
  expect(listener).toHaveBeenCalledTimes(2);
});
