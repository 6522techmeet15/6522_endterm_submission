// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { AllowanceSetup } from "@/features/automations/components/allowance-form";
import type { PermissionForm, PermissionsModel } from "@/features/transfers/lib/permissions";
import { PRIYA, RAHUL } from "../../../fixtures";
import { act, fireEvent, renderWithApp, screen, testServices } from "../../../test-utils";

const SAM = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";

async function renderForm() {
  const request = vi.fn<(form: PermissionForm) => Promise<string>>(async () => "");
  const model = { session: { address: "0x00000000000000000000000000000000000000b0" }, busy: null, message: null, tokens: [], request, run: (_scope: string, fn: () => unknown) => fn() } as unknown as PermissionsModel;
  const { services } = await testServices();
  renderWithApp(<AllowanceSetup model={model} />, services);
  await act(() => services.start());
  await act(() => services.contacts.save([{ name: "Rahul", address: RAHUL } as never, { name: "Priya", address: PRIYA } as never]));
  return { request, services };
}

describe("Spend limit form (automatic payments)", () => {
  it("has no option to let the key pay anyone", async () => {
    await renderForm();
    expect(screen.queryByText(/Any recipient/)).toBeNull();
  });

  it("All contacts names the contacts saved now, and not one added afterwards", async () => {
    const { request, services } = await renderForm();
    fireEvent.click(screen.getByRole("checkbox", { name: /All contacts/ }));
    await act(() => services.contacts.save([...services.contacts.list(), { name: "Sam", address: SAM } as never]));
    fireEvent.click(screen.getByRole("button", { name: "Ask MetaMask for this permission" }));
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0]![0].payees).toEqual([RAHUL, PRIYA]);
  });

  it("refuses a limit with no recipient", async () => {
    const { request } = await renderForm();
    fireEvent.click(screen.getByRole("button", { name: "Ask MetaMask for this permission" }));
    expect(request).not.toHaveBeenCalled();
    expect(screen.getByText("Pick at least one contact, or All contacts.")).toBeTruthy();
  });
});

describe("Spend limit form: contacts", () => {
  it("with no contacts, says so and offers to add one", async () => {
    const onPeople = vi.fn();
    const model = { session: { address: "0x00000000000000000000000000000000000000b0" }, busy: null, message: null, tokens: [], run: vi.fn() } as unknown as PermissionsModel;
    const { services } = await testServices();
    renderWithApp(<AllowanceSetup model={model} onPeople={onPeople} />, services);
    await act(() => services.start());
    expect(screen.getByText(/No contacts yet\. A permission only pays people you saved\./)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add a contact" }));
    expect(onPeople).toHaveBeenCalledOnce();
  });

  it("a picked contact shows in the preview by name", async () => {
    await renderForm();
    fireEvent.click(screen.getByRole("checkbox", { name: /Priya/ }));
    const preview = screen.getByRole("complementary", { name: "What MetaMask will be asked" });
    expect(preview.textContent).toContain("Priya");
  });
});

describe("Spend limit form: what MetaMask will be asked", () => {
  it("says it is a cap for each day that does not carry over, not an amount for the whole time at once", async () => {
    await renderForm();
    const preview = screen.getByRole("complementary", { name: "What MetaMask will be asked" });
    expect(preview.textContent).toContain("0.001 ETH a day");
    expect(preview.textContent).toContain("Never more than 0.001 ETH in one day. What isn't sent doesn't carry over to the next day, so 0.007 ETH is the most over all 7 days.");
  });
});
