import { useRef, useState, type FormEvent } from "react";
import { checksumOrNull } from "#packages/core/permissions/index.js";
import type { Address } from "#packages/core/wallet/index.js";
import { delegationFrameworkFor } from "#packages/shared/config/delegation.js";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { EmptyState } from "@/components/ui/empty-state";
import { Field, FIELD_CLASS } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { Menu } from "@/components/ui/menu";
import { Orb } from "@/components/ui/orb";
import { PageHeader } from "@/components/ui/section";
import {
  exportContacts,
  MAX_IMPORT_BYTES,
  NAME_MAX_LENGTH,
  parseContactsFile,
  removeContact,
  renameContact,
  reviewContact,
  reviewImport,
  type Contact,
  type ContactContext,
  type ContactReview,
  type ImportRow,
  type OnchainFacts,
} from "@/features/contacts/lib/contacts";
import { NETWORK, TOKENS } from "@/lib/config";
import { shortAddress } from "@/lib/format";
import { cx } from "@/lib/utils";
import { useChanges, useServices } from "@/providers/services-provider";

/** MetaMask's smart-account code on this network, if networks.json lists the delegation framework here. */
const KNOWN_DELEGATE = delegationFrameworkFor(NETWORK.key).statelessDelegator;

type Mode =
  | { kind: "list" }
  | { kind: "add"; name: string; address: string; busy: boolean; review?: ContactReview; facts?: OnchainFacts | null | undefined; reviewed?: string }
  | { kind: "rename"; address: string; name: string; error?: string }
  | { kind: "remove"; address: string }
  | { kind: "clear" }
  | { kind: "import"; busy: boolean; network: string | null; rows: ImportRow[]; facts: Map<string, OnchainFacts | null> };
type Message = { tone: "positive" | "caution" | "negative"; text: string } | null;

const reviewKey = (name: string, address: string) => `${name.trim()}\u0000${address.trim()}`;
const NOT_SAVED = "The contacts database did not save it, so it lasts until you reload. Start the chat server, then reload the page.";
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
/** Pay and the row's menu show on hover or keyboard focus (always on touch screens). */
const REVEAL = "opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100";

/** The people the user pays. Only user clicks change them; no agent tool can. `onPay` opens a payment to that address. */
export function ContactsView({ onPay }: { onPay?: (address: string) => void }) {
  const { contacts: model, contactsSync, reservedNames, core, notice } = useServices();
  useChanges(model.changes);
  useChanges(contactsSync.changes);
  const contacts = model.list();
  const [query, setQuery] = useState("");
  const [mode, setModeState] = useState<Mode>({ kind: "list" });
  const [message, setMessage] = useState<Message>(() => {
    const dropped = model.dropped();
    return dropped ? { tone: "caution", text: `${plural(dropped, "saved entry was", "saved entries were")} unreadable or duplicated and ignored.` } : null;
  });
  // The mode an async check started in; a check whose mode was left meanwhile is dropped.
  const current = useRef(mode);
  const setMode = (m: Mode) => {
    current.current = m;
    setModeState(m);
  };
  const fileInput = useRef<HTMLInputElement>(null);
  /** A new action clears the last one's message. */
  const start = (m: Mode) => {
    setMessage(null);
    setMode(m);
  };

  const ctx = async (facts: OnchainFacts | null | undefined, existing: readonly Contact[] = contacts): Promise<ContactContext> => ({
    reserved: reservedNames,
    tokenAddresses: TOKENS.map((t) => t.address),
    ...(KNOWN_DELEGATE ? { knownDelegate: KNOWN_DELEGATE } : {}),
    existing,
    ownAccount: (await core.walletAdapter?.getAccount().catch(() => null)) ?? null,
    onchain: facts,
  });
  // Contract / EIP-7702 facts, read through the user's own wallet RPC (the same read as check_address).
  const checkOnchain = async (address: Address): Promise<OnchainFacts | null> => {
    try {
      const facts = await core.controller!.agentPort().checkAddress(address);
      return { accountType: facts.accountType, ...(facts.delegatedTo ? { delegatedTo: facts.delegatedTo } : {}) };
    } catch {
      return null;
    }
  };

  const commit = async (next: readonly Contact[], done: string) => {
    setMode({ kind: "list" });
    const saved = await model.save(next);
    setMessage(saved ? { tone: "positive", text: done } : { tone: "caution", text: `${done} ${NOT_SAVED}` });
  };

  const checkAdd = async (m: Extract<Mode, { kind: "add" }>) => {
    if (m.busy) return;
    const busy = { ...m, busy: true };
    setMode(busy);
    setMessage(null);
    const checked = checksumOrNull(m.address.trim());
    const facts = checked ? await checkOnchain(checked) : undefined;
    const review = reviewContact({ name: m.name, address: m.address }, await ctx(facts));
    if (current.current !== busy) return; // cancelled while the chain was being read
    if (review.contact && review.warnings.length === 0) return commit([...contacts, review.contact], `Saved ${review.contact.name}.`);
    setMode({ ...m, busy: false, review, facts, reviewed: reviewKey(m.name, m.address) });
  };

  const confirmAdd = async (m: Extract<Mode, { kind: "add" }>) => {
    if (m.reviewed !== reviewKey(m.name, m.address)) return;
    // Checked again against the current list: it may have changed meanwhile.
    const review = reviewContact({ name: m.name, address: m.address }, await ctx(m.facts));
    if (review.contact) return commit([...contacts, review.contact], `Saved ${review.contact.name}.`);
    setMode({ ...m, review });
  };

  const startImport = async (file: File) => {
    setMessage(null);
    if (file.size > MAX_IMPORT_BYTES) return setMessage({ tone: "negative", text: "That file is too large to be a contacts file." });
    const parsed = parseContactsFile(await file.text());
    if (!parsed.ok) return setMessage({ tone: "negative", text: parsed.error });
    const m: Extract<Mode, { kind: "import" }> = { kind: "import", busy: true, network: parsed.network, rows: [], facts: new Map() };
    setMode(m);
    const addresses = [...new Set(parsed.entries.map((e) => checksumOrNull(e.address.trim())).filter((a): a is Address => a !== null))];
    for (let i = 0; i < addresses.length; i += 5) {
      const batch = addresses.slice(i, i + 5);
      const facts = await Promise.all(batch.map(checkOnchain));
      batch.forEach((a, j) => m.facts.set(a, facts[j] ?? null));
    }
    if (current.current !== m) return;
    setMode({ ...m, busy: false, rows: reviewImport(parsed.entries, await ctx(undefined), (a) => m.facts.get(a) ?? null) });
  };

  const confirmImport = async (m: Extract<Mode, { kind: "import" }>) => {
    const rows = reviewImport(m.rows.map((r) => r.input), await ctx(undefined), (a) => m.facts.get(a) ?? null);
    const added = rows.flatMap((r) => (r.review.contact ? [r.review.contact] : []));
    if (!added.length) return setMode({ ...m, rows });
    commit([...contacts, ...added], `Added ${plural(added.length, "contact", "contacts")}.`);
  };

  const saveRename = (m: Extract<Mode, { kind: "rename" }>) => {
    const result = renameContact(contacts, m.address, m.name, reservedNames);
    if ("error" in result) return setMode({ ...m, error: result.error });
    commit(result.contacts, `Renamed to ${result.contacts.find((c) => c.address === m.address)?.name ?? "the new name"}.`);
  };

  const clearAll = async () => {
    const count = contacts.length;
    setMode({ kind: "list" });
    const kept = model.save([]);
    notice("You removed all your contacts. Transfers to people you saved before now need a typed address.");
    setMessage((await kept) ? { tone: "positive", text: `Removed ${plural(count, "contact", "contacts")}.` } : { tone: "caution", text: "Removed, but the contacts database did not save it, so they return after a reload. Start the chat server, then remove them again." });
  };

  const download = () => {
    const url = URL.createObjectURL(new Blob([exportContacts(contacts, NETWORK.key)], { type: "application/json" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: `ethps-contacts-${NETWORK.key}.json` });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const idle = mode.kind === "list";
  const q = query.trim().toLowerCase();
  const shown = q ? contacts.filter((c) => c.name.toLowerCase().includes(q) || c.address.toLowerCase().includes(q)) : contacts;
  const cancel = () => setMode({ kind: "list" });
  return (
    <main className="flex-1 overflow-auto px-6">
      <div className="beside-deck mx-auto grid w-full max-w-[680px] content-start gap-8 pt-9 pb-20">
        <PageHeader title="People">
          <div className="flex items-center gap-1">
            <Button label="Add" icon="plus" size="sm" variant="primary" disabled={!idle} data-contacts="add" onClick={() => start({ kind: "add", name: "", address: "", busy: false })} />
            <Menu
              label="More"
              items={[
                { label: "Import", hooks: { "data-contacts": "import" }, onSelect: () => fileInput.current?.click() },
                { label: "Export", disabled: contacts.length === 0, hooks: { "data-contacts": "export" }, onSelect: download },
                { label: "Clear all", danger: true, disabled: !idle || contacts.length === 0, hooks: { "data-action": "clear-contacts" }, onSelect: () => start({ kind: "clear" }) },
              ]}
            />
          </div>
          <input
            ref={fileInput}
            type="file"
            accept="application/json,.json"
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void startImport(file);
            }}
          />
        </PageHeader>

        {contactsSync.status?.state === "unreachable" && (
          <p id="contacts-sync" role="status" className="-mt-4 text-[14px] text-amber">
            The contacts database is not reachable, so changes are not saved. Start the chat server, then reload the page.
          </p>
        )}

        <div id="contacts-body" className="grid content-start gap-8">
          {message &&
            (message.tone === "positive" ? (
              <p role="status" className="flex items-center gap-2 text-[14.5px] text-jade">
                <Icon name="checkFill" className="size-[18px] shrink-0" />
                {message.text}
              </p>
            ) : (
              <Callout tone={message.tone} title={message.text} alert />
            ))}
          {mode.kind === "add" && <AddForm mode={mode} onChange={setMode} onCheck={(m) => void (m.review?.contact && m.reviewed ? confirmAdd(m) : checkAdd(m))} onCancel={cancel} />}
          {mode.kind === "import" && <ImportPreview mode={mode} onConfirm={() => void confirmImport(mode)} onCancel={cancel} />}
          {mode.kind === "clear" && (
            <Callout
              tone="caution"
              title={contacts.length === 1 ? "Remove your only contact?" : `Remove all ${contacts.length} contacts?`}
              body="This cannot be undone. Export them first to keep a copy."
              actions={
                <>
                  <Button label="Remove all" variant="danger" size="sm" data-action="clear-contacts-yes" onClick={clearAll} />
                  <Button label="Keep" variant="ghost" size="sm" data-action="clear-contacts-cancel" onClick={cancel} />
                </>
              }
            />
          )}
          {contacts.length > 0 && mode.kind !== "add" && (
            <div className="relative">
              <Icon name="search" className="pointer-events-none absolute top-1/2 left-4 size-[18px] -translate-y-1/2 text-ink-3" />
              <input type="search" aria-label="Search people" placeholder="Search" autoComplete="off" spellCheck={false} value={query} onChange={(e) => setQuery(e.target.value)} className={cx(FIELD_CLASS, "w-full pl-11")} />
            </div>
          )}
          {contacts.length === 0 ? (
            mode.kind !== "add" && <EmptyState title="No one saved yet" body="Add the people you pay. Only you can change this list." compact />
          ) : shown.length === 0 ? (
            <p className="text-ink-3">No one matches “{query.trim()}”.</p>
          ) : (
            <ul className="grid gap-0.5">
              {shown.map((c) =>
                mode.kind === "rename" && mode.address === c.address ? (
                  <li key={c.address} className="contact-item -mx-3 flex items-start gap-3.5 rounded-[18px] bg-well/70 px-3 py-3">
                    <Orb address={c.address} name={mode.name || c.name} />
                    <form
                      className="grid min-w-0 flex-1 gap-1.5"
                      onSubmit={(e: FormEvent) => {
                        e.preventDefault();
                        saveRename(mode);
                      }}
                    >
                      <div className="flex items-center gap-1.5">
                        <label className="sr-only" htmlFor="contact-rename-input">
                          New name for {c.name}
                        </label>
                        <input
                          id="contact-rename-input"
                          value={mode.name}
                          maxLength={NAME_MAX_LENGTH}
                          autoComplete="off"
                          autoFocus
                          onFocus={(e) => e.target.select()}
                          onChange={(e) => setMode({ ...mode, name: e.target.value })}
                          className={cx(FIELD_CLASS, "min-h-10 flex-1 bg-sheet")}
                        />
                        <Button type="submit" label="Save" size="sm" variant="primary" data-contacts="rename-save" />
                        <Button label="Cancel" size="sm" variant="ghost" data-contacts="cancel" onClick={cancel} />
                      </div>
                      {mode.error && (
                        <p className="text-[13.5px] text-coral" role="alert">
                          {mode.error}
                        </p>
                      )}
                    </form>
                  </li>
                ) : mode.kind === "remove" && mode.address === c.address ? (
                  <li key={c.address} className="contact-item -mx-3 flex items-center gap-3.5 rounded-[18px] bg-coral-soft px-3 py-3">
                    <Orb address={c.address} name={c.name} />
                    <span className="min-w-0 flex-1">
                      Remove <strong className="font-semibold">{c.name}</strong>?
                    </span>
                    <Button label="Remove" size="sm" variant="danger" data-contacts="remove-yes" onClick={() => commit(removeContact(contacts, c.address), `Removed ${c.name}.`)} />
                    <Button label="Keep" size="sm" variant="ghost" data-contacts="cancel" onClick={cancel} />
                  </li>
                ) : (
                  <li key={c.address} className="contact-item group -mx-3 flex items-center gap-3.5 rounded-[18px] px-3 py-3 transition-colors hover:bg-well/70">
                    <Orb address={c.address} name={c.name} />
                    <span className="grid min-w-0 flex-1 gap-px">
                      <span className="truncate font-[550]">{c.name}</span>
                      <span className="text-[13.5px] text-ink-3" title={c.address}>
                        {shortAddress(c.address)}
                      </span>
                    </span>
                    {onPay && <Button label="Pay" aria-label={`Pay ${c.name}`} size="sm" className={REVEAL} data-contacts="pay" onClick={() => onPay(c.address)} />}
                    <Menu
                      label={`More for ${c.name}`}
                      className={REVEAL}
                      items={[
                        {
                          label: "Copy address",
                          onSelect: () =>
                            void (navigator.clipboard?.writeText(c.address) ?? Promise.reject(new Error("no clipboard"))).then(
                              () => setMessage({ tone: "positive", text: `Copied ${c.name}'s address.` }),
                              () => setMessage({ tone: "caution", text: "Could not copy: this browser did not allow it." }),
                            ),
                        },
                        { label: "Rename", disabled: !idle, hooks: { "data-contacts": "rename" }, onSelect: () => start({ kind: "rename", address: c.address, name: c.name }) },
                        { label: "Remove", danger: true, disabled: !idle, hooks: { "data-contacts": "remove" }, onSelect: () => start({ kind: "remove", address: c.address }) },
                      ]}
                    />
                  </li>
                ),
              )}
            </ul>
          )}
        </div>
      </div>
    </main>
  );
}

function AddForm({ mode, onChange, onCheck, onCancel }: { mode: Extract<Mode, { kind: "add" }>; onChange: (m: Mode) => void; onCheck: (m: Extract<Mode, { kind: "add" }>) => void; onCancel: () => void }) {
  const r = mode.review;
  const confirmable = r?.contact && r.warnings.length > 0 && mode.reviewed === reviewKey(mode.name, mode.address);
  // A changed value needs a new check; a stale "Save anyway" must not save it.
  const edit = (field: "name" | "address", value: string) => {
    const next = { ...mode, [field]: value };
    if (next.reviewed && next.reviewed !== reviewKey(next.name, next.address)) {
      delete next.review;
      delete next.reviewed;
    }
    onChange(next);
  };
  return (
    <form
      aria-label="Add a person"
      className="grid gap-3 border-b border-hair pb-6"
      onSubmit={(e) => {
        e.preventDefault();
        onCheck(mode);
      }}
    >
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,2.4fr)]">
        <Field id="contact-name" label="Name">
          <input id="contact-name" value={mode.name} maxLength={NAME_MAX_LENGTH} autoComplete="off" placeholder="Asha" autoFocus onChange={(e) => edit("name", e.target.value)} className={FIELD_CLASS} />
        </Field>
        <Field id="contact-address" label="Address">
          <input id="contact-address" value={mode.address} maxLength={42} autoComplete="off" spellCheck={false} placeholder="0x…" onChange={(e) => edit("address", e.target.value)} className={FIELD_CLASS} />
        </Field>
      </div>
      {r && r.errors.length > 0 && <Callout tone="negative" title="Cannot save this contact" items={[...r.errors]} alert />}
      {r && r.warnings.length > 0 && <Callout tone="caution" title="Check before saving" items={[...r.warnings]} alert />}
      {r && r.notes.length > 0 && <Callout tone="neutral" title="Note" items={[...r.notes]} />}
      <div className="flex flex-wrap gap-1.5">
        {confirmable ? (
          <Button type="submit" label="Save anyway" size="sm" variant="caution" data-contacts="add-confirm" />
        ) : (
          <Button type="submit" label={mode.busy ? "Checking…" : "Check and save"} size="sm" variant="primary" disabled={mode.busy} data-contacts="add-save" />
        )}
        <Button label="Cancel" size="sm" variant="ghost" data-contacts="cancel" onClick={onCancel} />
      </div>
    </form>
  );
}

const IMPORT_TONES = { ok: "text-jade", warn: "text-amber", skip: "text-coral" } as const;

function ImportPreview({ mode, onConfirm, onCancel }: { mode: Extract<Mode, { kind: "import" }>; onConfirm: () => void; onCancel: () => void }) {
  if (mode.busy) return <p className="text-ink-3">Checking the file's addresses…</p>;
  const adding = mode.rows.filter((r) => r.review.contact);
  return (
    <div className="grid gap-3 border-b border-hair pb-6">
      <p className="font-semibold">
        Import {plural(mode.rows.length, "entry", "entries")}: {adding.length} to add
      </p>
      {mode.network && mode.network !== NETWORK.key && <p className="text-ink-3">This file was exported on {mode.network}; the checks below were run on this network.</p>}
      <ul className="grid gap-2 text-[14px] [overflow-wrap:anywhere]">
        {mode.rows.map((r, i) => {
          const status = r.review.contact ? (r.review.warnings.length ? "warn" : "ok") : "skip";
          const why = [...r.review.errors, ...r.review.warnings, ...r.review.notes];
          return (
            <li key={i} className={cx(status === "skip" && "text-ink-3")}>
              <span className={cx("text-[13px] font-medium", IMPORT_TONES[status])}>{{ ok: "Add", warn: "Add, with warnings", skip: "Skip" }[status]}</span>{" "}
              <strong className="font-semibold">{r.review.contact?.name ?? (r.input.name || "(no name)")}</strong> <span className="text-ink-2">{r.review.contact?.address ?? (r.input.address || "(no address)")}</span>
              {why.length > 0 && (
                <ul className="mt-1 grid list-disc gap-1 pl-5 text-ink-2">
                  {why.map((t) => (
                    <li key={t}>{t}</li>
                  ))}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
      <div className="flex flex-wrap gap-1.5">
        <Button
          label={adding.length ? `Add ${plural(adding.length, "contact", "contacts")}` : "Nothing to add"}
          size="sm"
          variant={adding.some((r) => r.review.warnings.length) ? "caution" : "primary"}
          disabled={adding.length === 0}
          data-contacts="import-confirm"
          onClick={onConfirm}
        />
        <Button label="Cancel" size="sm" variant="ghost" data-contacts="cancel" onClick={onCancel} />
      </div>
    </div>
  );
}
