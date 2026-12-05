// @vitest-environment jsdom
import { parseEther } from "ethers";
import { describe, expect, it } from "vitest";
import { SettingsView } from "@/features/settings/components/settings";
import { loadAgentLimit } from "@/features/settings/lib/agent-limit";
import type { PrivateWordsRemote } from "@/features/settings/lib/private-words";
import { NETWORK } from "@/lib/config";
import { act, fireEvent, renderWithApp, screen, testServices, within } from "../../../test-utils";

async function renderSettings(privateWords?: PrivateWordsRemote) {
  const { services } = await testServices();
  if (privateWords) Object.assign(services, { privateWords });
  const { chat } = renderWithApp(<SettingsView />, services);
  await act(() => services.start());
  /** The toasts' texts; a setting's notice is never a chat line. */
  const toasts = () => {
    expect(chat.items.filter((i) => i.kind === "ethps")).toEqual([]);
    return services.toasts.list().map((t) => t.text);
  };
  return { services, toasts };
}

describe("Settings", () => {
  it("is one page of groups; System only with the control token, and no activity log", async () => {
    await renderSettings();
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["Assistant", "Privacy", "Wallet", "Emergency"]);
    expect(screen.queryByRole("tab")).toBeNull();
  });

  it("largest payment: refuses a bad value, saves a good one for the controller and says so in a toast", async () => {
    const { services, toasts } = await renderSettings();
    fireEvent.click(screen.getByRole("button", { name: /^Change the largest payment, now/ }));
    const input = screen.getByRole("textbox", { name: /Limit in ETH per transaction/ });
    fireEvent.change(input, { target: { value: "abc" } });
    fireEvent.click(screen.getByRole("button", { name: "Save limit" }));
    expect(document.getElementById("limit-message")!.dataset.tone).toBe("error");

    fireEvent.change(input, { target: { value: "0.5" } });
    fireEvent.click(screen.getByRole("button", { name: "Save limit" }));
    expect(screen.getByText(/Saved\. The assistant can propose up to 0\.5 ETH/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Change the largest payment, now 0.5 ETH" })).toBeTruthy();
    expect(services.core.controller!.agentSpendingLimit()).toBe(parseEther("0.5"));
    expect(loadAgentLimit(services.storage, NETWORK.key, 1n, parseEther("100"))).toBe(parseEther("0.5"));
    expect(toasts()).toEqual([expect.stringContaining("You set the assistant's limit to 0.5 ETH")]);
  });

  it("automatic payments: the switch says so in a toast and opens what they are paid from", async () => {
    const { services, toasts } = await renderSettings();
    const toggle = screen.getByRole("switch", { name: "Automatic payments" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    expect(services.settings.automaticOn).toBe(true);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(toasts()).toEqual([expect.stringMatching(/^Automatic payments are on\./)]);
    expect(screen.getByText(/is paid without a click only if a permission you granted in MetaMask covers it/)).toBeTruthy();
  });

  it("private words: shows the saved words, refuses a word the assistant needs, adds and removes one at a time", async () => {
    let saved = ["Sharma"];
    const remote: PrivateWordsRemote = { load: async () => saved, save: async (words) => void (saved = [...words]) };
    await renderSettings(remote);
    const privacy = screen.getByRole("region", { name: "Privacy" });
    expect(await within(privacy).findByText("Sharma")).toBeTruthy();

    fireEvent.click(within(privacy).getByRole("button", { name: "Add" }));
    const input = screen.getByRole("textbox", { name: "Private word" });
    fireEvent.change(input, { target: { value: "ETH" } });
    await act(async () => fireEvent.submit(input));
    expect(await screen.findByText(/cannot be hidden/)).toBeTruthy();
    expect(saved).toEqual(["Sharma"]);

    fireEvent.change(input, { target: { value: " Acme  Corp" } });
    await act(async () => fireEvent.submit(input));
    expect(saved).toEqual(["Sharma", "Acme Corp"]);
    expect(within(privacy).getByText("Acme Corp")).toBeTruthy();

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Remove Sharma" })));
    expect(saved).toEqual(["Acme Corp"]);
  });

  it("private words: without a chat token there is nothing to save to", async () => {
    await renderSettings();
    expect(screen.getByText(/no chat server token/)).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Private word" })).toBeNull();
  });

  it("lock everything asks for the optional backup address before anything is prepared", async () => {
    await renderSettings();
    expect(document.getElementById("auto-panic-backup")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Lock" }));
    expect(screen.getByText("Every token approval goes back to 0.")).toBeTruthy();
    expect(screen.getByLabelText("Backup address (optional)")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(document.getElementById("auto-panic-backup")).toBeNull();
  });
});
