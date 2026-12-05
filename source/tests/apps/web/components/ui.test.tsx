// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { Button } from "@/components/ui/button";
import { act, fireEvent, render, screen } from "../test-utils";
import { Badge } from "@/components/ui/badge";
import { Callout } from "@/components/ui/callout";
import { KeyValues } from "@/components/ui/key-values";
import { Disclosure } from "@/components/ui/disclosure";
import { Stepper } from "@/components/ui/stepper";
import { Dialog } from "@/components/ui/dialog";
import { ToastStack } from "@/components/ui/toast";
import { createToasts, MAX_TOASTS, TOAST_MS } from "@/lib/utils";


describe("Button", () => {
  it("is a plain button with its label, passing data attributes and clicks through", () => {
    const onClick = vi.fn();
    render(<Button label="Approve" data-action="proceed" data-id="p1" onClick={onClick} />);
    const button = screen.getByRole("button", { name: "Approve" });
    expect(button.getAttribute("type")).toBe("button");
    expect(button.dataset).toMatchObject({ action: "proceed", id: "p1" });
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("icon-only: the label becomes its accessible name and tooltip", () => {
    render(<Button label="Copy address" icon="copy" iconOnly />);
    const button = screen.getByRole("button", { name: "Copy address" });
    expect(button.getAttribute("title")).toBe("Copy address");
    expect(button.textContent).toBe("");
  });

  it("does not click when disabled", () => {
    const onClick = vi.fn();
    render(<Button label="Send" disabled onClick={onClick} />);
    fireEvent.click(screen.getByRole("button"));
    expect(onClick).not.toHaveBeenCalled();
  });
});


it("Badge keeps the harness's .badge class and shows its text", () => {
  const { container } = render(<Badge tone="positive">Confirmed</Badge>);
  expect(container.querySelector(".badge")?.textContent).toBe("Confirmed");
});


describe("Callout", () => {
  it("keeps the harness hooks and drops empty items", () => {
    const { container } = render(<Callout tone="caution" title="Check 2 things" items={["One", "", "Two"]} />);
    expect(container.querySelectorAll(".callout .callout-list li")).toHaveLength(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("is announced only when it is an alert", () => {
    render(<Callout tone="negative" title="Blocked" body="Nothing was sent." alert />);
    expect(screen.getByRole("alert").textContent).toContain("Nothing was sent.");
  });
});


it("KeyValues renders dt/dd pairs, which the harness reads as card fields", () => {
  const { container } = render(<KeyValues rows={[{ label: "From", value: "0xabc", mono: true }, { label: "Network", value: "Anvil" }]} />);
  const fields = [...container.querySelectorAll("dt")].map((dt) => [dt.textContent, dt.nextElementSibling?.tagName, dt.nextElementSibling?.textContent]);
  expect(fields).toEqual([["From", "DD", "0xabc"], ["Network", "DD", "Anvil"]]);
});


it("Disclosure is a details element, closed unless asked to be open", () => {
  const { container } = render(<><Disclosure summary="Checks">a</Disclosure><Disclosure summary="Details" open>b</Disclosure></>);
  expect([...container.querySelectorAll("details")].map((d) => [d.querySelector("summary")?.textContent, d.open])).toEqual([["Checks", false], ["Details", true]]);
});


it("Stepper marks the current step and says each step's status to screen readers", () => {
  render(<Stepper label="Transfer progress" steps={[{ label: "Checked", status: "done" }, { label: "Your approval", status: "current" }, { label: "MetaMask", status: "failed" }]} />);
  const steps = screen.getByRole("list", { name: "Transfer progress" }).querySelectorAll("li");
  expect([...steps].map((s) => s.textContent)).toEqual(["Checked (done)", "Your approval (now)", "MetaMask (stopped)"]);
  expect(steps[1]?.getAttribute("aria-current")).toBe("step");
});


describe("Dialog", () => {
  it("opens as a modal named by its title, and closes when told to", () => {
    const { container, rerender } = render(<Dialog open title="Settings" onClose={() => {}}>body</Dialog>);
    const dialog = container.querySelector("dialog")!;
    expect(dialog.open).toBe(true);
    expect(screen.getByRole("dialog", { name: "Settings" })).toBe(dialog);
    rerender(<Dialog open={false} title="Settings" onClose={() => {}}>body</Dialog>);
    expect(dialog.open).toBe(false);
  });

  it("Esc and the close button ask the parent instead of closing by themselves", () => {
    const onClose = vi.fn();
    const { container } = render(<Dialog open title="Approve?" closeLabel="Decide later" onClose={onClose}>body</Dialog>);
    const esc = fireEvent(container.querySelector("dialog")!, new Event("cancel", { cancelable: true }));
    expect(esc).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Decide later" }));
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(container.querySelector("dialog")!.open).toBe(true);
  });
});

describe("Toasts", () => {
  it("info and warnings go by themselves; an error stays until closed", () => {
    vi.useFakeTimers();
    try {
      const toasts = createToasts();
      toasts.push("Saved.");
      toasts.push("Your phone wallet disconnected.", "warning");
      toasts.push("A change could not be saved.", "error");
      vi.advanceTimersByTime(TOAST_MS);
      expect(toasts.list().map((t) => t.tone)).toEqual(["error"]);
      toasts.dismiss(toasts.list()[0]!.id);
      expect(toasts.list()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it(`shows at most ${MAX_TOASTS}: the oldest goes first, an error last; the same text again replaces the old one`, () => {
    const toasts = createToasts();
    toasts.push("Broken.", "error");
    for (const text of ["One.", "Two.", "Three."]) toasts.push(text);
    expect(toasts.list().map((t) => t.text)).toEqual(["Broken.", "Two.", "Three."]);
    toasts.push("Two.");
    expect(toasts.list().map((t) => t.text)).toEqual(["Broken.", "Three.", "Two."]);
  });

  it("renders each toast as text with its tone and a close button", () => {
    const toasts = createToasts();
    render(<ToastStack toasts={toasts} />);
    act(() => toasts.push("<b>Saved</b>"));
    const toast = screen.getByRole("status");
    expect(toast.textContent).toBe("<b>Saved</b>"); // text, never markup
    expect(toast.dataset.tone).toBe("info");
    act(() => toasts.push("Broken.", "error"));
    expect(screen.getByRole("alert").dataset.tone).toBe("error");
    fireEvent.click(screen.getAllByRole("button", { name: "Close" })[0]!);
    expect(screen.queryByRole("status")).toBeNull();
  });
});
