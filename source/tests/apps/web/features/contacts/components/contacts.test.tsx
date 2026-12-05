// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { ContactsView } from "@/features/contacts/components/contacts";
import { PRIYA, RAHUL } from "../../../fixtures";
import { act, fireEvent, memoryState, renderWithApp, screen, testServices } from "../../../test-utils";

async function renderContacts(saved = memoryState()) {
  const { services } = await testServices(undefined, undefined, saved);
  await services.contacts.save([{ name: "Rahul", address: RAHUL } as never]);
  const onPay = vi.fn();
  const { chat } = renderWithApp(<ContactsView onPay={onPay} />, services);
  await act(() => services.start());
  return { services, chat, onPay };
}
const names = () => [...document.querySelectorAll("#contacts-body .contact-item")].map((li) => li.textContent);
/** Opens a "…" menu and picks an item. */
const pick = (menu: string, item: string) => {
  fireEvent.click(screen.getByRole("button", { name: menu }));
  fireEvent.click(screen.getByRole("menuitem", { name: item }));
};

describe("ContactsView", () => {
  it("lists the contacts; Pay on a row opens a payment to that address", async () => {
    const { onPay } = await renderContacts();
    expect(names()).toEqual([expect.stringContaining("Rahul")]);
    expect(document.getElementById("contacts-sync")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Pay Rahul" }));
    expect(onPay).toHaveBeenCalledWith(RAHUL);
  });

  it("says when the contacts database is not reachable, so changes are not kept", async () => {
    const saved = memoryState();
    await renderContacts({ ...saved, handle: (url, init) => (new URL(url).pathname === "/contacts" ? null : saved.handle(url, init)) });
    expect(document.getElementById("contacts-sync")?.textContent).toMatch(/not reachable, so changes are not saved/);
  });

  it("search narrows the list by name or address", async () => {
    const { services } = await renderContacts();
    await act(() => services.contacts.save([...services.contacts.list(), { name: "Priya", address: PRIYA } as never]));
    const search = screen.getByRole("searchbox", { name: "Search people" });
    fireEvent.change(search, { target: { value: "pri" } });
    expect(names()).toEqual([expect.stringContaining("Priya")]);
    fireEvent.change(search, { target: { value: RAHUL.slice(2, 8).toLowerCase() } });
    expect(names()).toEqual([expect.stringContaining("Rahul")]);
    fireEvent.change(search, { target: { value: "zz" } });
    expect(screen.getByText("No one matches “zz”.")).toBeTruthy();
  });

  it("adds a contact after its checks; the shared address book has it at once", async () => {
    const { services } = await renderContacts();
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.change(document.getElementById("contact-name")!, { target: { value: "Priya" } });
    fireEvent.change(document.getElementById("contact-address")!, { target: { value: PRIYA } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check and save" })));
    await screen.findByText("Saved Priya.");
    expect(services.addressBook.entries().map((e) => e.name)).toEqual(["Rahul", "Priya"]);
  });

  it("renames and removes, each removal confirmed first", async () => {
    const { services } = await renderContacts();
    pick("More for Rahul", "Rename");
    fireEvent.change(document.getElementById("contact-rename-input")!, { target: { value: "Rahul K" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(services.addressBook.entries().map((e) => e.name)).toEqual(["Rahul K"]);
    pick("More for Rahul K", "Remove");
    expect(services.contacts.list()).toHaveLength(1); // not yet
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(services.addressBook.entries()).toEqual([]);
  });

  it("Clear all (in the page's menu) asks first, and says so in a toast, not in the chat", async () => {
    const { services, chat } = await renderContacts();
    pick("More", "Clear all");
    expect(screen.getByText(/Remove your only contact\?/)).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Remove all" })));
    expect(services.contacts.list()).toEqual([]);
    expect(screen.getByText("Removed 1 contact.")).toBeTruthy();
    expect(services.toasts.list()).toEqual([expect.objectContaining({ tone: "info", text: expect.stringMatching(/^You removed all your contacts/) })]);
    expect(chat.items.filter((i) => i.kind === "ethps")).toEqual([]);
  });
});
