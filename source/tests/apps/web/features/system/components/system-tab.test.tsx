// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { SystemTab } from "@/features/system/components/system-tab";
import type { ControlAction, ControlClient, SystemStatus } from "@/features/system/lib/control";
import { cleanup, fireEvent, render, screen, waitFor } from "../../../test-utils";
import { NETWORK_KEY } from "@/lib/config";

const STATUS: SystemStatus = {
  mode: "background",
  startedAt: "2026-11-23T10:00:00.000Z",
  network: "sepolia",
  networks: ["sepolia", "anvil"],
  chat: true,
  model: { provider: "ollama", name: "qwen3:8b" },
  models: [
    { id: "ollama", label: "local" },
    { id: "openrouter", label: "hosted" },
    { id: "anthropic", label: "hosted" },
  ],
  keys: { openrouter: false, anthropic: true },
  services: [
    { id: "chat-server", name: "chat server", port: 8000, reused: false, healthy: true },
    { id: "ollama", name: "Ollama", port: 11434, reused: true, healthy: false },
  ],
  busy: null,
  result: null,
  failure: null,
  events: ["2026-11-23T10:00:00.000Z start mode=background"],
  version: { current: "0.2.0", kind: "installed" },
  update: null,
};

function fakeClient(status: SystemStatus | null = STATUS, reply: { ok: true } | { ok: false; message: string } = { ok: true }) {
  const sent: [ControlAction, Record<string, unknown> | undefined][] = [];
  const client: ControlClient = {
    status: async () => status,
    send: async (action, body) => (sent.push([action, body]), reply),
  };
  return { client, sent };
}


describe("Settings > System (#166)", () => {
  it("lists the services with their port and health, and which were started outside ETHPS", async () => {
    render(<SystemTab client={fakeClient().client} />);
    expect(await screen.findByText("Ollama not answering")).toBeTruthy();
    const ollama = screen.getByText("Ollama");
    expect(ollama.closest("li")?.getAttribute("data-healthy")).toBe("false");
    expect(ollama.closest("li")?.textContent).toContain("started outside ETHPS");
    expect(screen.getByText("chat server").closest("li")?.textContent).toContain("port 8000");
    expect(screen.getByText(/Running in the background since/)).toBeTruthy();
  });

  it("warns when the zkAPI client does not answer like a model server (#200)", async () => {
    const zkapi = { url: "http://127.0.0.1:8787/v1", problem: "Something answers at http://127.0.0.1:8787/v1, but not like an OpenAI-compatible server." };
    render(<SystemTab client={fakeClient({ ...STATUS, zkapi }).client} />);
    expect(await screen.findByText("The zkAPI client is not usable.")).toBeTruthy();
    expect(screen.getByText(/not like an OpenAI-compatible server/)).toBeTruthy();
  });

  it("says nothing about the zkAPI client when it answers", async () => {
    render(<SystemTab client={fakeClient({ ...STATUS, zkapi: { url: "http://127.0.0.1:8787/v1", problem: null } }).client} />);
    await screen.findByText("Ollama");
    expect(screen.queryByText("The zkAPI client is not usable.")).toBeNull();
  });

  it("Model opens the More models card, where models are picked", async () => {
    const onModels = vi.fn();
    render(<SystemTab client={fakeClient().client} onModels={onModels} />);
    fireEvent.click(await screen.findByRole("button", { name: "Choose a model" }));
    expect(onModels).toHaveBeenCalledOnce();
  });

  it("a network switched here wins over the page's own pick on the next load; a refused switch keeps it", async () => {
    window.localStorage.setItem(NETWORK_KEY, "ethereum");
    render(<SystemTab client={fakeClient(STATUS, { ok: false, message: "ETHPS is still busy with the last change." }).client} />);
    fireEvent.click(await screen.findByRole("button", { name: /^Change the network/ }));
    fireEvent.change(screen.getByLabelText(/^Network/), { target: { value: "anvil" } });
    fireEvent.click(screen.getByRole("button", { name: "Switch network" }));
    await screen.findByRole("alert");
    expect(window.localStorage.getItem(NETWORK_KEY)).toBe("ethereum");
    cleanup();
    render(<SystemTab client={fakeClient().client} />);
    fireEvent.click(await screen.findByRole("button", { name: /^Change the network/ }));
    fireEvent.change(screen.getByLabelText(/^Network/), { target: { value: "anvil" } });
    fireEvent.click(screen.getByRole("button", { name: "Switch network" }));
    await waitFor(() => expect(window.localStorage.getItem(NETWORK_KEY)).toBeNull());
  });

  it("shows why a change was refused", async () => {
    render(<SystemTab client={fakeClient(STATUS, { ok: false, message: "ETHPS is still busy with the last change." }).client} />);
    fireEvent.click(await screen.findByRole("button", { name: /^Change the network/ }));
    fireEvent.change(screen.getByLabelText(/^Network/), { target: { value: "anvil" } });
    fireEvent.click(screen.getByRole("button", { name: "Switch network" }));
    expect((await screen.findByRole("alert")).textContent).toBe("ETHPS is still busy with the last change.");
  });

  it("shows a failed service's last lines as plain text", async () => {
    const failure = { service: "chat-server", name: "chat server", text: "chat stopped (exit code 1).", tail: ["<b>Traceback</b>", "ValueError: no key"] };
    render(<SystemTab client={fakeClient({ ...STATUS, failure }).client} />);
    expect(await screen.findByText("The chat server stopped.")).toBeTruthy();
    const pre = screen.getByText(/ValueError: no key/);
    expect(pre.textContent).toContain("<b>Traceback</b>");
    expect(pre.querySelector("b")).toBeNull();
  });

  it("stops ETHPS only after asking", async () => {
    const { client, sent } = fakeClient();
    render(<SystemTab client={client} />);
    fireEvent.click(await screen.findByRole("button", { name: "Stop ETHPS" }));
    expect(sent).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Yes, stop ETHPS" }));
    expect(await screen.findByText("ETHPS is stopped.")).toBeTruthy();
    expect(sent).toEqual([["/stop", undefined]]);
  });

  it("says when ETHPS does not answer", async () => {
    render(<SystemTab client={fakeClient(null).client} />);
    expect(await screen.findByText("ETHPS is not answering.")).toBeTruthy();
  });

  it("switches the network only to a different one", async () => {
    const { client, sent } = fakeClient();
    render(<SystemTab client={client} />);
    fireEvent.click(await screen.findByRole("button", { name: "Change the network, now sepolia" }));
    const button = screen.getByRole("button", { name: "Switch network" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Network \(now sepolia\)/), { target: { value: "anvil" } });
    fireEvent.click(button);
    await waitFor(() => expect(sent).toEqual([["/network", { network: "anvil" }]]));
  });

  it("checks for updates, then offers to install a newer version (#163)", async () => {
    const { client, sent } = fakeClient();
    const { rerender } = render(<SystemTab client={client} />);
    fireEvent.click(await screen.findByRole("button", { name: "Check for updates" }));
    await waitFor(() => expect(sent).toEqual([["/update/check", undefined]]));
    expect(screen.queryByRole("button", { name: /^Install / })).toBeNull();

    const newer = fakeClient({ ...STATUS, update: { ok: true, latest: "0.3.0", newer: true, canInstall: true, page: "https://example.test/releases", text: "ETHPS 0.3.0 is available." } });
    rerender(<SystemTab client={newer.client} />);
    fireEvent.click(await screen.findByRole("button", { name: "Install 0.3.0" }));
    await waitFor(() => expect(newer.sent).toEqual([["/update/install", undefined]]));
  });

  it("links to the Releases page when updates can't be checked here, and a clone has no update button", async () => {
    const noGh = fakeClient({ ...STATUS, update: { ok: true, newer: null, canInstall: false, page: "https://example.test/releases", text: "gh is not installed" } });
    const { unmount } = render(<SystemTab client={noGh.client} />);
    expect(((await screen.findByText("Open the Releases page")) as HTMLAnchorElement).href).toBe("https://example.test/releases");
    unmount();

    render(<SystemTab client={fakeClient({ ...STATUS, version: { current: null, kind: "clone" } }).client} />);
    expect(await screen.findByText(/A clone gets new versions/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Check for updates" })).toBeNull();
  });
});

describe("Settings > System: the private browser window", () => {
  const browser = { available: true, open: null, step: null } as const;

  it("is not shown without a proxy (Tor) set up, or by an older server", async () => {
    render(<SystemTab client={fakeClient({ ...STATUS, browser: { ...browser, available: false } }).client} />);
    await screen.findByText("Ollama");
    expect(document.getElementById("system-private-window")).toBeNull();
  });

  it("opens the setup window or the private window, and follows the steps until done", async () => {
    let step: { waiting: boolean; ok: boolean; text: string } | null = null;
    const sent: [ControlAction, Record<string, unknown> | undefined][] = [];
    const client: ControlClient = {
      status: async () => ({ ...STATUS, browser: { ...browser, open: "tor", step } }),
      send: async (action, body) => (sent.push([action, body]), { ok: true }),
    };
    render(<SystemTab client={client} />);
    const row = (await screen.findByText("Private browser window")).closest("#system-private-window")!;
    expect(row.getAttribute("data-window")).toBe("tor");
    expect(row.textContent).toMatch(/only their sign-in pages are reached\s+directly/);
    step = { waiting: true, ok: true, text: "Close the private window (the whole browser window ETHPS runs in)." };
    fireEvent.click(screen.getByRole("button", { name: "Set up MetaMask" }));
    await waitFor(() => expect(sent).toEqual([["/browser", { mode: "setup" }]]));
    expect(await screen.findByText(/Close the private window/, {}, { timeout: 4000 })).toBeTruthy();
    expect((screen.getByRole("button", { name: "Open the private window" }) as HTMLButtonElement).disabled).toBe(true);
    step = { waiting: false, ok: true, text: "MetaMask is set up. ETHPS is open again in the private window." };
    expect(await screen.findByText(/MetaMask is set up/, {}, { timeout: 4000 })).toBeTruthy();
    expect((screen.getByRole("button", { name: "Open the private window" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows why a window could not open", async () => {
    const { client } = fakeClient({ ...STATUS, browser }, { ok: false, message: "ETHPS is still busy." });
    render(<SystemTab client={client} />);
    fireEvent.click(await screen.findByRole("button", { name: "Open the private window" }));
    expect((await screen.findByText("ETHPS is still busy.")).getAttribute("data-browser-step")).toBe("failed");
  });
});

describe("Settings > System: switching (#327)", () => {
  const steps = [
    { id: "ollama", label: "Ollama", state: "done", text: "", line: "" },
    { id: "ollama-model", label: "The local model", state: "running", text: "", line: "pulling 3a2b: 45%" },
  ] as const;

  it("shows each install step with the running one's progress, and Cancel", async () => {
    const { client, sent } = fakeClient({ ...STATUS, busy: "model", steps, cancellable: true });
    render(<SystemTab client={client} />);
    expect(await screen.findByText("pulling 3a2b: 45%")).toBeTruthy();
    expect(document.querySelector('[data-step="ollama"]')?.getAttribute("data-state")).toBe("done");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(sent).toEqual([["/cancel", undefined]]));
  });

  it("shows the failed step's fix after a failed switch", async () => {
    const failed = [{ id: "ollama-model", label: "The local model", state: "failed", text: "Check your internet connection.", line: "" }] as const;
    render(<SystemTab client={fakeClient({ ...STATUS, steps: failed, result: { ok: false, text: "Nothing was changed.", at: "" } }).client} />);
    expect(await screen.findByText("Check your internet connection.")).toBeTruthy();
  });

  it("turns an assistant on or off with the whole new list, and the document reader on its own", async () => {
    const { client, sent } = fakeClient({ ...STATUS, uses: ["claude", "chat"], documents: false });
    render(<SystemTab client={client} onModels={() => {}} />);
    fireEvent.click(await screen.findByRole("switch", { name: "Use ETHPS with Codex" }));
    fireEvent.click(screen.getByRole("switch", { name: "Use ETHPS with Claude Code" }));
    fireEvent.click(screen.getByRole("switch", { name: "Check links and PDFs" }));
    await waitFor(() =>
      expect(sent).toEqual([
        ["/uses", { uses: ["claude", "chat", "codex"] }],
        ["/uses", { uses: ["chat"] }],
        ["/uses", { documents: true }],
      ]),
    );
  });

  it("has no switch for the document reader once it is on: it can't be turned off (#512)", async () => {
    render(<SystemTab client={fakeClient({ ...STATUS, uses: ["claude", "chat"], documents: true }).client} onModels={() => {}} />);
    expect(await screen.findByRole("switch", { name: "Use ETHPS with Codex" })).toBeTruthy();
    expect(screen.queryByRole("switch", { name: "Check links and PDFs" })).toBeNull();
  });

  it("offers to remove a local model left after switching to a hosted one", async () => {
    const { client, sent } = fakeClient({ ...STATUS, model: { provider: "openrouter", name: "openai/gpt-4o-mini" }, leftovers: { model: "qwen3:8b" } });
    render(<SystemTab client={client} onModels={() => {}} />);
    expect(await screen.findByText(/qwen3:8b is still on this computer/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove it" }));
    await waitFor(() => expect(sent).toEqual([["/remove-model", undefined]]));
  });
});

describe("Settings > System: uninstall (#328, #484)", () => {
  it("opens the same uninstall page as Uninstall ETHPS, which asks what to remove; nothing is chosen here", async () => {
    const { client, sent } = fakeClient();
    render(<SystemTab client={client} />);
    fireEvent.click(await screen.findByRole("button", { name: "Uninstall…" }));
    await waitFor(() => expect(sent).toEqual([["/uninstall", undefined]]));
    expect(await screen.findByText(/The uninstall opened in a new browser tab/)).toBeTruthy();
    expect(screen.queryByRole("checkbox")).toBeNull();
    // ETHPS keeps running until the user confirms on that page: the tab is still the System tab.
    expect(screen.getByRole("button", { name: "Uninstall…" })).toBeTruthy();
  });
});

describe("Settings > System: Tor (#329)", () => {
  it("finds Tor, then switches to it on the port that answers", async () => {
    const { client, sent } = fakeClient({ ...STATUS, tor: { proxy: "", platform: "linux" } });
    client.findTor = async () => [9150];
    render(<SystemTab client={client} />);
    fireEvent.click(await screen.findByText("Set up Tor"));
    expect(screen.getByText(/sudo apt install tor/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Use Tor" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Check for Tor" }));
    expect(await screen.findByText("Found Tor (Tor Browser).")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Use Tor" }));
    await waitFor(() => expect(sent).toEqual([["/tor/use", { port: 9150 }]]));
  });

  it("says when Tor is not running yet", async () => {
    const { client } = fakeClient({ ...STATUS, tor: { proxy: "", platform: "win32" } });
    client.findTor = async () => [];
    render(<SystemTab client={client} />);
    fireEvent.click(await screen.findByText("Set up Tor"));
    fireEvent.click(screen.getByRole("button", { name: "Check for Tor" }));
    expect(await screen.findByText(/Tor is not running yet/)).toBeTruthy();
  });

  it("shows the proxy in use, and turns it off", async () => {
    const { client, sent } = fakeClient({ ...STATUS, tor: { proxy: "socks5h://127.0.0.1:9050", platform: "linux" } });
    render(<SystemTab client={client} />);
    expect(await screen.findByText("Private connection (Tor): on")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    await waitFor(() => expect(sent).toEqual([["/tor/off", undefined]]));
  });
});

describe("Settings: the zkAPI section", () => {
  const CLIENT = {
    supported: true,
    installed: true,
    passwordSaved: false,
    running: false,
    port: 8787,
    funding: null,
    wallet: null,
  } satisfies NonNullable<SystemStatus["zkapiClient"]>;
  // The client's quote: the deposit and its network fee at the client's fee ceiling (#508).
  const FUNDING = { phase: "waiting_funds", address: "0x1414aD8D223Cdb32160daaA357BE823a6f9235E5", chainId: 11155111, ethBalanceWei: "0", depositGwei: "2935725", message: "", sendWei: "3412345000000000", enough: false };
  const WAITING = { ...CLIENT, passwordSaved: true, running: true, funding: FUNDING, wallet: { funded: false, balanceGwei: null, pendingSettlement: false } };
  const ACTIVE = {
    ...WAITING,
    funding: { ...FUNDING, phase: "active" },
    wallet: { funded: true, balanceGwei: "29989821", pendingSettlement: false },
    withdrawal: { phase: "ready", noteId: 11, privateGwei: "29989821", destination: null, message: "", receivedWei: null, maxFeeWei: null, minReceivedWei: null, transaction: null },
  };
  const ME = "0x2222222222222222222222222222222222222222";

  it("asks for the access password once and sends it to the control server only", async () => {
    const { client, sent } = fakeClient({ ...STATUS, zkapiClient: CLIENT });
    render(<SystemTab client={client} />);
    expect(await screen.findByText("Needs zkAPI's access password")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("zkAPI Sepolia access password"), { target: { value: " pass word " } });
    fireEvent.click(screen.getByRole("button", { name: "Save and start" }));
    await waitFor(() => expect(sent).toEqual([["/zkapi/password", { password: "pass word" }]]));
  });

  it("shows where to send Sepolia test ETH while no deposit is open, and Send from my wallet opens Send to it", async () => {
    const onPay = vi.fn();
    const { client, sent } = fakeClient({ ...STATUS, zkapiClient: WAITING });
    render(<SystemTab client={client} onPay={onPay} />);
    expect(await screen.findByText("Waiting for a deposit")).toBeTruthy();
    expect(screen.getByText("at least 0.0035 Sepolia ETH")).toBeTruthy();
    expect(screen.getByAltText("The funding address as a QR code")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Send from my wallet" }));
    expect(onPay).toHaveBeenCalledWith("0x1414aD8D223Cdb32160daaA357BE823a6f9235E5");
    expect(sent).toEqual([]);
  });

  it("says how much more to send when what arrived does not cover the deposit and its fee", async () => {
    const short = { ...WAITING, funding: { ...FUNDING, ethBalanceWei: "2935725000000000", sendWei: "476620000000000" } };
    render(<SystemTab client={fakeClient({ ...STATUS, zkapiClient: short }).client} />);
    expect(await screen.findByText("at least 0.0005 Sepolia ETH more")).toBeTruthy();
    expect(screen.getByText("At this address now: 0.002936 ETH.")).toBeTruthy();
  });

  it("says the deposit waits for confirmation once enough ETH arrived (#508)", async () => {
    const arrived = { ...WAITING, funding: { ...FUNDING, ethBalanceWei: "3500000000000000", sendWei: "0", enough: true } };
    render(<SystemTab client={fakeClient({ ...STATUS, zkapiClient: arrived }).client} />);
    expect(await screen.findByText("Waiting for confirmation…")).toBeTruthy();
    expect(screen.getByText(/takes a few minutes/)).toBeTruthy();
  });

  it("always shows the deposit, and Add money says an open deposit cannot be topped up", async () => {
    const { client } = fakeClient({ ...STATUS, zkapiClient: ACTIVE });
    render(<SystemTab client={client} />);
    expect(await screen.findByText("Ready")).toBeTruthy();
    expect(screen.getByText("0.02999 ETH")).toBeTruthy();
    expect(screen.queryByAltText("The funding address as a QR code")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add money" }));
    expect(screen.getByText("cannot add to an open one")).toBeTruthy();
    expect(screen.getByAltText("The funding address as a QR code")).toBeTruthy();
  });

  it("gets a quote for a withdrawal only after the user accepts that it cannot be undone", async () => {
    const { client, sent } = fakeClient({ ...STATUS, zkapiClient: ACTIVE });
    render(<SystemTab client={client} myAddress={ME} />);
    fireEvent.click(await screen.findByRole("button", { name: "Withdraw" }));
    fireEvent.click(screen.getByRole("button", { name: "My wallet" }));
    const quote = screen.getByRole("button", { name: "Get a quote" }) as HTMLButtonElement;
    expect(quote.disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(quote);
    await waitFor(() => expect(sent).toEqual([["/zkapi/withdraw/quote", { destination: ME }]]));
  });

  it("shows the quote's fee and sends the approval of that quote", async () => {
    const quote = { id: "q1", noteId: 11, destination: ME, payoutWei: "29989821000000000", estimatedFeeWei: "300000000000000", maxFeeWei: "1000000000000000", minReceivedWei: "28989821000000000", expiresAt: 0, warnings: [] };
    const { client, sent } = fakeClient({ ...STATUS, zkapiClient: { ...ACTIVE, withdraw: { step: "quoted", quote, text: "" } } });
    render(<SystemTab client={client} />);
    expect(await screen.findByText("You receive at least")).toBeTruthy();
    expect(screen.getByText("0.02899 ETH")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Approve and withdraw" }));
    await waitFor(() => expect(sent).toEqual([["/zkapi/withdraw/approve", { quoteId: "q1" }]]));
  });
});
