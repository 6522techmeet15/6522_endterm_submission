// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { ChatView } from "@/features/chat/components/chat";
import { Verdict } from "@/features/chat/components/verdict";
import { DebugLog } from "@/features/chat/components/debug-log";
import { ChatCard } from "@/features/chat/components/chat-card";
import { cardLine, cardStatus, statusLine } from "@/features/chat/lib/cards";
import { ChatModel, type ChatItem } from "@/features/chat/lib/chat-model";
import type { CardEntry } from "@/features/sessions/lib/entries";
import { cleanVerdict } from "../../../fixtures";
import { act, answer, chatServer, fireEvent, render, renderWithApp, screen, testServices, withHealth, within } from "../../../test-utils";

// The shipped limit is one file per message; these tests pin 3 so the code for several files stays covered.
vi.mock("@/features/documents/lib/documents", async (actual) => ({ ...(await actual<typeof import("@/features/documents/lib/documents")>()), MAX_ATTACHMENTS: 3 }));

/** With a reader configured, every attached file is checked PASS unless a test says otherwise. */
async function renderChat(steps: unknown[], readerConfigured = false) {
  const server = chatServer(steps);
  const { services } = await testServices(undefined, server.fetchImpl);
  vi.spyOn(services.reader, "configured", "get").mockReturnValue(readerConfigured);
  let n = 0;
  vi.spyOn(services.documents, "upload").mockImplementation(async (file) => ({ ...cleanVerdict, documentId: String(++n).padStart(32, "a"), label: file.name }));
  const view = renderWithApp(<ChatView onReview={() => {}} onConnect={() => {}} onAction={() => {}} />, services);
  await act(() => services.start());
  return { ...view, services };
}

/** Lets the checks started by attaching finish. */
const settle = () => act(() => new Promise((r) => setTimeout(r, 0)));
const pickFiles = (...files: File[]) => fireEvent.change(document.getElementById("document-upload")!, { target: { files } });
const pdf = (name = "invoice.pdf") => new File(["%PDF"], name, { type: "application/pdf" });

/** Renders the chat with a reader that gives this verdict, types a message and attaches a PDF. */
async function attachPdf(verdict: "PASS" | "FLAG" | "REJECT", steps: unknown[] = [], mockSend = true) {
  const view = await renderChat(steps, true);
  const v = { ...cleanVerdict, verdict };
  vi.mocked(view.services.documents.upload).mockResolvedValue(v);
  vi.spyOn(view.services.documents, "confirm").mockResolvedValue({ ...v, confirmed: true });
  const send = mockSend ? vi.spyOn(view.chat, "send").mockResolvedValue() : vi.spyOn(view.chat, "send");
  const box = screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: "pay this" } });
  pickFiles(pdf());
  await settle();
  const submit = () => act(async () => fireEvent.submit(document.getElementById("chat-form")!));
  return { ...view, send, box, submit };
}

const chatCards = () => document.querySelectorAll("#chat .msg-document article.verdict").length;
const sendButton = () => document.getElementById("send-message") as HTMLButtonElement;
const chip = () => document.querySelector("#attached-file [data-attachment]");
const boxVerdict = () => document.querySelector("#attached-file article.verdict");

describe("ChatView", () => {
  it("a card shows the same line the model gets, with the countdown beside it", async () => {
    const { services } = await testServices();
    await act(() => services.start());
    const expiresAt = new Date(Date.now() + 120_000).toISOString();
    vi.spyOn(services.core.controller!, "getReview").mockReturnValue({ state: "awaiting_user_approval", expiresAt } as never);
    const entry: CardEntry = { id: "k1", turnId: "t1", at: 1, kind: "card", card: "transfer", ref: "p1", text: "checked a transfer of 0.01 ETH to Rahul.", note: "No permission." };
    renderWithApp(<ChatCard entry={entry} onReview={() => {}} />, services);
    const shown = document.querySelector(".msg-card")!;
    const countdown = shown.querySelector("[data-countdown]")!.textContent!;
    expect(countdown).toMatch(/^\d:\d\d left$/);
    expect(shown.querySelector("[data-card-state]")!.textContent!.replace(countdown, "")).toBe(statusLine(entry, cardStatus(entry, services.core)!));
    expect(`${entry.text} ${shown.querySelector("[data-card-state]")!.textContent!.replace(countdown, "")}`).toBe(cardLine(entry, cardStatus(entry, services.core)));
  });

  it("an automatic payment in its cancel window shows how long until it pays, beside Cancel", async () => {
    const { services } = await testServices();
    await act(() => services.start());
    const review = (payAt?: number) => ({ state: "auto_authorised", execution: { mode: "automatic", reasons: [], checks: [], ...(payAt ? { payAt } : {}) } }) as never;
    const getReview = vi.spyOn(services.core.controller!, "getReview").mockReturnValue(review());
    const entry: CardEntry = { id: "k1", turnId: "t1", at: 1, kind: "card", card: "transfer", ref: "p1", text: "checked a transfer of 0.01 ETH to Rahul." };
    expect(cardStatus(entry, services.core)).toEqual({ kind: "automatic", payAt: null }); // the reply is still running
    getReview.mockReturnValue(review(Date.now() + 10_000));
    renderWithApp(<ChatCard entry={entry} onReview={() => {}} />, services);
    expect(document.querySelector("[data-pay-countdown]")!.textContent).toBe("Pays in 10 s");
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(cardLine(entry, cardStatus(entry, services.core))).not.toContain("Pays in"); // the model's line is unchanged
  });

  it("home: no balance, the same heading as without a wallet, then Send, Receive and Swap, which say what was picked", async () => {
    const server = chatServer([]);
    const { services } = await testServices(undefined, server.fetchImpl);
    const onAction = vi.fn();
    renderWithApp(<ChatView place="home" onReview={() => {}} onConnect={() => {}} onAction={onAction} />, services);
    await act(() => services.start());
    await screen.findByRole("group", { name: "Wallet actions" });
    const heading = screen.getByRole("heading", { level: 1 });
    expect(heading.textContent).toBe("Pay anyone, safely.");
    expect(heading.parentElement!.textContent).toBe("Pay anyone, safely.Nothing leaves your wallet until you approve it.SendReceiveSwap");
    fireEvent.click(within(screen.getByRole("group", { name: "Wallet actions" })).getByRole("button", { name: "Send" }));
    expect(onAction).toHaveBeenCalledWith("send");
    expect(document.getElementById("chat-form")).toBeTruthy();
  });

  it("the message box shows no scrollbar while its text fits", async () => {
    await renderChat([]);
    expect((screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement).style.overflowY).toBe("hidden");
  });

  it("Enter sends; the reply is shown as text, never as markup, and app messages look different", async () => {
    const { chat } = await renderChat([answer('**Hi** <img src=x onerror="alert(1)">')]);
    const box = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(box, { target: { value: "hello" } });
    await act(async () => fireEvent.keyDown(box, { key: "Enter" }));
    await screen.findByText("Hi");
    const chatLog = document.getElementById("chat")!;
    expect(chatLog.querySelector("img")).toBeNull();
    expect(chatLog.textContent).toContain('<img src=x onerror="alert(1)">');
    expect(chatLog.querySelector("strong")?.textContent).toBe("Hi");
    act(() => chat.append("Access layer", "Confirmed: 0.01 ETH to Rahul."));
    expect(chatLog.querySelector(".msg-system .msg-system-body > p")?.textContent).toBe("ETHPS Confirmed: 0.01 ETH to Rahul.");
  });

  it("while a reply runs, Stop replaces Send and a waiting bubble holds its place; pressing Stop ends the reply and brings Send back", async () => {
    const hanging = withHealth((async (url: string | URL | Request, init?: RequestInit) => {
      if (new URL(String(url)).pathname !== "/chat") throw new TypeError("offline");
      return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    }) as typeof fetch);
    const { services } = await testServices(undefined, hanging);
    renderWithApp(<ChatView onReview={() => {}} onConnect={() => {}} onAction={() => {}} />, services);
    await act(() => services.start());
    const box = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(box, { target: { value: "hello" } });
    await act(async () => fireEvent.keyDown(box, { key: "Enter" }));
    const stop = await screen.findByRole("button", { name: "Stop the reply" });
    const send = document.getElementById("send-message") as HTMLButtonElement;
    expect(send.hidden && send.disabled).toBe(true); // still there: test drivers read it to see a reply end
    expect(document.querySelector("#chat #assistant-replying")).not.toBeNull();
    expect(document.getElementById("agent-status")!.textContent).toBe("The assistant is replying"); // kept for screen readers and whassup-world
    await act(async () => fireEvent.click(stop));
    expect(document.getElementById("assistant-replying")).toBeNull();
    await screen.findByText(/^Stopped\./);
    expect(screen.queryByRole("button", { name: "Stop the reply" })).toBeNull();
    expect(send.hidden).toBe(false);
  });

  it("a zkAPI reply that waits says it is preparing the private payment (#506); another model's does not", async () => {
    for (const zkapi of [true, false]) {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const hanging = withHealth((async (url: string | URL | Request, init?: RequestInit) => {
        if (new URL(String(url)).pathname !== "/chat") throw new TypeError("offline");
        return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
      }) as typeof fetch);
      const { services } = await testServices(undefined, hanging);
      const view = renderWithApp(<ChatView onReview={() => {}} onConnect={() => {}} onAction={() => {}} />, services);
      vi.spyOn(view.chat, "paidThroughZkapi", "get").mockReturnValue(zkapi);
      await act(() => services.start());
      const box = screen.getByRole("textbox", { name: "Message" });
      fireEvent.change(box, { target: { value: "hello" } });
      await act(async () => fireEvent.keyDown(box, { key: "Enter" }));
      await screen.findByRole("button", { name: "Stop the reply" });
      expect(document.querySelector("[data-zkapi-key]")).toBeNull(); // not at once: most replies come sooner
      await act(async () => void vi.advanceTimersByTime(8_000));
      expect(Boolean(document.querySelector("[data-zkapi-key]"))).toBe(zkapi);
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Stop the reply" })));
      vi.useRealTimers();
      view.unmount();
    }
  });

  it("the note under the chat box points to Settings > zkAPI for the client ETHPS runs, and keeps its own text for the user's client (#509)", async () => {
    const { services } = await testServices(undefined, withHealth((async () => { throw new TypeError("offline"); }) as typeof fetch));
    renderWithApp(<ChatView onReview={() => {}} onConnect={() => {}} onAction={() => {}} />, services);
    await act(() => services.start());
    await act(() => new Promise((r) => setTimeout(r, 0)));
    const ethps = { supported: true, installed: true, passwordSaved: false, running: false, port: 8787, funding: null, wallet: null };
    act(() => {
      Object.assign(services.model, { zkapi: { client: "unreachable", fallback: "none" }, ethpsZkapi: ethps });
      services.model.changes.notify();
    });
    const note = () => document.getElementById("zkapi-client-note")?.textContent ?? "";
    expect(note()).toMatch(/access password.*Settings > zkAPI/);
    expect(note()).not.toMatch(/zkapi-clientd|ethps\.local\.toml/);
    act(() => {
      Object.assign(services.model, { ethpsZkapi: { ...ethps, installed: false } });
      services.model.changes.notify();
    });
    expect(note()).toMatch(/Start zkapi-clientd, or check model\.zkapi\.base_url in ethps\.local\.toml/);
    // ETHPS's client is ready, but one the user runs for the intent judge (#298) does not answer: its own note names its setting.
    const ready = { ...ethps, passwordSaved: true, running: true, funding: null, wallet: { funded: true, balanceGwei: "1", pendingSettlement: false } };
    act(() => {
      Object.assign(services.model, { zkapi: { client: "ok", fallback: "none" }, ethpsZkapi: ready });
      services.model.changes.notify();
    });
    expect(document.getElementById("zkapi-client-note")).toBeNull();
    act(() => {
      Object.assign(services.model, { zkapi: { client: "unreachable", fallback: "none", lane: "judge" } });
      services.model.changes.notify();
    });
    expect(note()).toMatch(/intent judge does not answer.*model\.zkapi\.judge_base_url/);
  });

  it("knows when the open chat's messages are paid through zkAPI: its own hosted pick on the zkAPI route, or the app-wide zkapi model", async () => {
    const { services } = await testServices(null);
    const chat = new ChatModel(services);
    const catalog = (provider: string) => ({ local: { ollama: "missing", ollamaModels: [], llamaServer: false, gguf: [] }, cloud: { zkapi: "ok", zkapiModels: [] }, default: { provider, id: "anthropic/claude-haiku-4.5" }, debug: false });
    services.models.catalog = catalog("zkapi") as typeof services.models.catalog;
    expect(chat.paidThroughZkapi).toBe(true);
    services.models.catalog = catalog("openrouter") as typeof services.models.catalog;
    expect(chat.paidThroughZkapi).toBe(false);
    chat.setModel({ provider: "openrouter", id: "anthropic/claude-haiku-4.5" });
    services.models.settings = { ...services.models.settings, route: "zkapi" };
    expect(chat.paidThroughZkapi).toBe(true);
    services.models.settings = { ...services.models.settings, route: "openrouter" };
    expect(chat.paidThroughZkapi).toBe(false);
  });

  it("says nothing under the chat box about who can see the user's internet address (Settings says it)", async () => {
    const health = (async (url: string | URL | Request) => {
      if (!String(url).endsWith("/health")) throw new TypeError("offline");
      return new Response(JSON.stringify({ status: "ok", model_route: "proxy" }), { status: 200 });
    }) as typeof fetch;
    const { services } = await testServices(undefined, health);
    renderWithApp(<ChatView onReview={() => {}} onConnect={() => {}} onAction={() => {}} />, services);
    await vi.waitFor(() => expect(services.model.route).toBe("proxy"));
    expect(document.getElementById("model-route")).toBeNull();
    expect(screen.queryByText(/sees the proxy's address, not yours/)).toBeNull();
  });

  it("an example question under the empty chat fills the box", async () => {
    await renderChat([]);
    fireEvent.click(screen.getByRole("button", { name: "What's my balance?" }));
    expect(document.querySelector("textarea")!.value).toBe("What's my balance?");
  });

  it("in the private window, offers the setup window under Connect wallet: Google and Apple sign-in need it", async () => {
    for (const privateWindow of [false, true]) {
      const { services } = await testServices(null);
      Object.assign(services.model, { privateWindow });
      const view = renderWithApp(<ChatView place="home" onReview={() => {}} onConnect={() => {}} onAction={() => {}} />, services);
      await act(() => services.start());
      await screen.findByRole("button", { name: "Connect wallet" });
      expect(Boolean(document.getElementById("setup-window-offer"))).toBe(privateWindow);
      if (privateWindow) expect(screen.getByText(/Google and Apple refuse sign-in over Tor/)).toBeTruthy();
      view.unmount();
    }
  });

  it("warns in a normal window when Tor is set up, and not in ./ethps browser's private window", async () => {
    const health = (async (url: string | URL | Request) => {
      if (!String(url).endsWith("/health")) throw new TypeError("offline");
      return new Response(JSON.stringify({ status: "ok", model_route: "proxy", private_connection: "ok" }), { status: 200 });
    }) as typeof fetch;
    const normal = await testServices(undefined, health);
    const view = renderWithApp(<ChatView onReview={() => {}} onConnect={() => {}} onAction={() => {}} />, normal.services);
    expect((await screen.findByText(/This is your normal browser/)).id).toBe("private-window-note");
    view.unmount();
    const { services } = await testServices(undefined, health);
    Object.assign(services.model, { privateWindow: true });
    renderWithApp(<ChatView onReview={() => {}} onConnect={() => {}} onAction={() => {}} />, services);
    // Who sees the address is now in Settings, not under the chat box: wait for /health instead.
    await vi.waitFor(() => expect(services.model.privateConnection).toBe("ok"));
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(document.getElementById("private-window-note")).toBeNull();
  });

  it("shows no internet-address note when the chat server does not say how it reaches the model", async () => {
    await renderChat([]);
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(document.getElementById("model-route")).toBeNull();
  });

  it("while a file is checked Send is off; a second Enter after Send sends once", async () => {
    const { chat, services } = await renderChat([], true);
    let done = () => {};
    vi.mocked(services.documents.upload).mockImplementation(() => new Promise((r) => (done = () => r({ ...cleanVerdict }))));
    const send = vi.spyOn(chat, "send").mockResolvedValue();
    const box = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(box, { target: { value: "pay this" } });
    pickFiles(pdf());
    expect(chip()?.getAttribute("data-verdict")).toBe("checking");
    expect(chip()?.textContent).toContain("Checking…");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Remove invoice.pdf" }).disabled).toBe(true);
    expect(sendButton().disabled).toBe(true);
    fireEvent.keyDown(box, { key: "Enter" });
    expect(send).not.toHaveBeenCalled();
    await act(async () => done());
    expect(chip()?.getAttribute("data-verdict")).toBe("PASS");
    expect(sendButton().disabled).toBe(false);
    fireEvent.keyDown(box, { key: "Enter" });
    fireEvent.keyDown(box, { key: "Enter", repeat: true });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(services.documents.upload).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("the same file pasted twice is one chip", async () => {
    await renderChat([], true);
    const box = screen.getByRole("textbox", { name: "Message" });
    const paste = () => fireEvent.paste(box, { clipboardData: { files: [new File(["%PDF"], "invoice.pdf", { type: "application/pdf", lastModified: Date.now() + Math.random() })] } });
    paste();
    await settle();
    paste();
    await settle();
    expect(document.querySelectorAll("#attached-file [data-attachment]")).toHaveLength(1);
  });

  it("PASS: attaching shows a checked chip; Send posts the card and the message together", async () => {
    const { send, box, submit } = await attachPdf("PASS");
    expect(document.getElementById("attached-file")?.textContent).toContain("invoice.pdf");
    expect(chip()?.getAttribute("data-verdict")).toBe("PASS");
    expect(chatCards()).toBe(0);
    await submit();
    expect(send).toHaveBeenCalledExactlyOnceWith("pay this", "typed", undefined, undefined, [expect.objectContaining({ ...cleanVerdict, verdict: "PASS" })]);
    expect(chatCards()).toBe(1);
    expect(box.value).toBe("");
    expect(document.getElementById("attached-file")).toBeNull();
  });

  it("FLAG: the chat box shows the verdict and Send is off until Continue anyway; then the card and the message go, not held", async () => {
    const { send, box, submit } = await attachPdf("FLAG");
    expect(chip()).toBeNull();
    expect(boxVerdict()?.classList.contains("verdict-flag")).toBe(true);
    expect(sendButton().disabled).toBe(true);
    await submit();
    expect(send).not.toHaveBeenCalled();
    expect(chatCards()).toBe(0);
    await act(async () => fireEvent.click(document.querySelector('#attached-file [data-action="continue"]')!));
    expect(sendButton().disabled).toBe(false);
    expect(document.querySelector('#attached-file [data-action="continue"]')).toBeNull();
    await submit();
    expect(send).toHaveBeenCalledExactlyOnceWith("pay this", "typed", undefined, undefined, [expect.objectContaining({ verdict: "FLAG", confirmed: true })]);
    expect(chatCards()).toBe(1);
    expect(box.value).toBe("");
    expect(document.getElementById("attached-file")).toBeNull();
  });

  it("FLAG with no message: after Continue, Send sends the file alone and the model answers", async () => {
    const { send, box, submit } = await attachPdf("FLAG", [answer("This is an invoice for 0.5 ETH. What would you like to do?")], false);
    fireEvent.change(box, { target: { value: "" } });
    await act(async () => fireEvent.click(document.querySelector('#attached-file [data-action="continue"]')!));
    await submit();
    expect(send).toHaveBeenCalledExactlyOnceWith("", "typed", undefined, undefined, [expect.objectContaining({ verdict: "FLAG", confirmed: true })]);
    expect(chatCards()).toBe(1);
    await screen.findByText("This is an invoice for 0.5 ETH. What would you like to do?");
  });

  it("REJECT: the chat box shows the reasons with no Continue and Send is off; Remove turns it on; nothing goes to the chat", async () => {
    const { send, box, submit } = await attachPdf("REJECT");
    expect(chip()).toBeNull();
    expect(boxVerdict()?.classList.contains("verdict-reject")).toBe(true);
    expect(document.querySelector('#attached-file [data-action="continue"]')).toBeNull();
    expect(sendButton().disabled).toBe(true);
    await submit();
    expect(send).not.toHaveBeenCalled();
    expect(box.value).toBe("pay this");
    fireEvent.click(screen.getByRole("button", { name: "Remove invoice.pdf" }));
    expect(document.getElementById("attached-file")).toBeNull();
    expect(sendButton().disabled).toBe(false);
    expect(chatCards()).toBe(0);
  });

  it("a failed check removes the chip, shows the error and keeps the text", async () => {
    const { services } = await renderChat([], true);
    vi.mocked(services.documents.upload).mockRejectedValue(new Error("Could not reach the document reader. Check that it is running, then try again."));
    const box = screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "pay this" } });
    pickFiles(pdf("a.pdf"));
    await settle();
    expect(document.getElementById("attached-file")).toBeNull();
    expect(document.getElementById("chat")!.textContent).toContain("Could not reach the document reader.");
    expect(box.value).toBe("pay this");
    expect(sendButton().disabled).toBe(false);
  });

  it("the draft and what was pasted into it do not follow you to another chat", async () => {
    const { chat } = await renderChat([]);
    const box = screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
    fireEvent.paste(box, { clipboardData: { files: [], getData: () => "0xabc" } });
    fireEvent.change(box, { target: { value: "pay 0xabc" } });
    act(() => chat.newChat());
    expect((screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement).value).toBe("");
    expect(chat.draftPaste).toEqual({ pasted: false, pastes: [] });
  });

  it("text pasted into Home's box while the open chat replies stays pasted in the new chat it starts (#367)", async () => {
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const fetchImpl = withHealth((async (url: string | URL | Request) => {
      if (new URL(String(url)).pathname !== "/chat") throw new TypeError("offline");
      await gate; // the first reply runs until released; later ones answer at once
      return new Response(JSON.stringify(answer("ok")), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch);
    const { services } = await testServices(undefined, fetchImpl);
    const { chat } = renderWithApp(<ChatView place="home" onReview={() => {}} onConnect={() => {}} onAction={() => {}} />, services);
    await act(() => services.start());
    let first!: Promise<void>;
    act(() => void (first = chat.send("hello")));
    expect(chat.busy).toBe(true);
    const box = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
    const address = "0x000000000000000000000000000000000000dEaD";
    fireEvent.paste(box, { clipboardData: { files: [], getData: () => address } });
    fireEvent.change(box, { target: { value: address } });
    release();
    await act(() => first);
    expect(chat.busy).toBe(false);
    const old = chat.session.id;
    fireEvent.change(box, { target: { value: `${address} pay this` } });
    expect(chat.session.id).not.toBe(old);
    await act(async () => fireEvent.keyDown(box, { key: "Enter" }));
    const user = chat.items.find((i) => i.kind === "user")!;
    expect(user.kind === "user" && user.pieces[0]).toEqual({ kind: "message", parts: [{ text: address, pasted: true }, { text: " pay this", pasted: false }] });
  });

  it("a chip does not follow you to another chat", async () => {
    const { chat } = await renderChat([], true);
    pickFiles(pdf());
    await settle();
    expect(chip()).not.toBeNull();
    act(() => chat.newChat());
    expect(document.getElementById("attached-file")).toBeNull();
  });

  it("a pasted screenshot is attached like a PDF, and the clip offers pictures (#171)", async () => {
    await renderChat([], true);
    expect(document.getElementById("document-upload")?.getAttribute("accept")).toBe("application/pdf,image/png,image/jpeg");
    const box = screen.getByRole("textbox", { name: "Message" });
    fireEvent.paste(box, { clipboardData: { files: [new File(["x"], "image.gif", { type: "image/gif" })], getData: () => "" } });
    expect(document.getElementById("attached-file")).toBeNull();
    fireEvent.paste(box, { clipboardData: { files: [new File(["\x89PNG"], "image.png", { type: "image/png" })] } });
    await settle();
    expect(document.getElementById("attached-file")?.textContent).toContain("image.png");
  });

  it("a pasted PDF is attached like a picked one, and pasted text is not", async () => {
    await renderChat([], true);
    const box = screen.getByRole("textbox", { name: "Message" });
    fireEvent.paste(box, { clipboardData: { files: [new File(["x"], "notes.txt", { type: "text/plain" })], getData: () => "x" } });
    expect(document.getElementById("attached-file")).toBeNull();
    fireEvent.paste(box, { clipboardData: { files: [new File(["%PDF"], "invoice.pdf", { type: "application/pdf" })] } });
    await settle();
    expect(document.getElementById("attached-file")?.textContent).toContain("invoice.pdf");
  });

  it("up to 3 files go with one message: a 4th is left out with a note, the clip is off when full", async () => {
    await renderChat([], true);
    const input = document.getElementById("document-upload") as HTMLInputElement;
    expect(input.multiple).toBe(true);
    const pick = async (...names: string[]) => {
      pickFiles(...names.map((n) => new File(["x"], n, { type: n.endsWith(".pdf") ? "application/pdf" : "image/jpeg", lastModified: 1 })));
      await settle();
    };
    await pick("a.pdf", "b.jpg");
    await pick("b.jpg"); // the same file again is not added twice
    expect(document.querySelectorAll("#attached-file [data-attachment]")).toHaveLength(2);
    await pick("c.jpg", "d.pdf");
    const chips = () => [...document.querySelectorAll("#attached-file [data-attachment]")].map((c) => c.textContent);
    expect(chips()).toEqual(["a.pdf", "b.jpg", "c.jpg"]);
    expect(document.getElementById("attach-note")?.textContent).toBe("You can attach up to 3 files to one message.");
    expect(input.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Remove b.jpg" }));
    expect(chips()).toEqual(["a.pdf", "c.jpg"]);
    expect(input.disabled).toBe(false);
    expect(document.getElementById("attach-note")).toBeNull();
  });

  it("a picture's chip shows the picture icon, a PDF's the PDF icon, in the box and in the sent message", async () => {
    const { chat, services } = await renderChat([answer("ok")], true);
    const ids = ["a", "b", "c"].map((c) => c.repeat(32));
    let n = 0;
    vi.mocked(services.documents.upload).mockImplementation(async (file) => ({ ...cleanVerdict, documentId: ids[n++]!, label: file.name, kind: "file" as const }));
    const box = screen.getByRole("textbox", { name: "Message" });
    fireEvent.paste(box, { clipboardData: { files: [new File(["x"], "photo.jpg", { type: "image/jpeg" }), new File(["x"], "shot.png", { type: "image/png" }), new File(["%PDF"], "invoice.pdf", { type: "application/pdf" })] } });
    expect([...document.querySelectorAll("#attached-file [data-attachment]")].map((c) => c.getAttribute("data-attachment"))).toEqual(["image", "image", "file"]);
    await settle();
    const labels = ["photo.jpg", "shot.png", "invoice.pdf"];
    expect(services.documents.upload).toHaveBeenCalledTimes(3);
    expect(services.documents.upload).toHaveBeenNthCalledWith(2, expect.objectContaining({ name: "shot.png" }), chat.session.id);
    const send = vi.spyOn(chat, "send").mockResolvedValue();
    fireEvent.change(box, { target: { value: "pay these" } });
    await act(async () => fireEvent.submit(document.getElementById("chat-form")!));
    expect(send).toHaveBeenCalledExactlyOnceWith("pay these", "typed", undefined, undefined, labels.map((label) => expect.objectContaining({ label })));
    expect(chatCards()).toBe(3);
    expect(document.getElementById("attached-file")).toBeNull();
  });

  it("a failed check of the 2nd file removes it and keeps the 1st; nothing is posted", async () => {
    const { chat, services } = await renderChat([], true);
    vi.mocked(services.documents.upload).mockResolvedValueOnce({ ...cleanVerdict, kind: "file", label: "a.pdf" }).mockRejectedValueOnce(new Error("The upload failed. Try uploading the document again."));
    const send = vi.spyOn(chat, "send").mockResolvedValue();
    const box = screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "pay this" } });
    pickFiles(pdf("a.pdf"), pdf("b.pdf"));
    await settle();
    expect([...document.querySelectorAll("#attached-file [data-attachment]")].map((c) => c.textContent)).toEqual(["a.pdf"]);
    expect(document.getElementById("chat")!.textContent).toContain("The upload failed.");
    expect(send).not.toHaveBeenCalled();
    expect(chatCards()).toBe(0);
    expect(box.value).toBe("pay this");
  });

  it("Up and Down recall sent messages like a shell, back to the unsent draft; a recalled paste stays pasted", async () => {
    const { chat } = await renderChat([answer("one"), answer("two")]);
    const box = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
    const send = async (text: string) => {
      fireEvent.change(box, { target: { value: text } });
      await act(async () => fireEvent.keyDown(box, { key: "Enter" }));
    };
    fireEvent.paste(box, { clipboardData: { files: [], getData: () => "first" } });
    await send("first");
    await send("second");
    fireEvent.change(box, { target: { value: "draft" } });
    const key = (k: string) => fireEvent.keyDown(box, { key: k });
    key("ArrowUp");
    expect(box.value).toBe("second");
    expect(chat.draftPaste.pasted).toBe(false); // "second" was typed: it stays typed
    key("ArrowUp");
    expect(box.value).toBe("first");
    expect(chat.draftPaste).toEqual({ pasted: true, pastes: ["first"] });
    key("ArrowUp");
    expect(box.value).toBe("first");
    key("ArrowDown");
    expect(chat.draftPaste.pasted).toBe(false); // moving on from the paste drops it (#256)
    key("ArrowDown");
    expect(box.value).toBe("draft");
  });

  it("the history is the open chat's saved messages: it survives leaving the chat view, and a new chat has none (#256)", async () => {
    const { chat, unmount, services } = await renderChat([answer("one"), answer("two")]);
    const box = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
    for (const text of ["line a\nline b", "short"]) {
      fireEvent.change(box(), { target: { value: text } });
      await act(async () => fireEvent.keyDown(box(), { key: "Enter" }));
    }
    unmount(); // the Wallet view replaces the chat view
    renderWithApp(<ChatView onReview={() => {}} onConnect={() => {}} onAction={() => {}} />, services, chat);
    fireEvent.keyDown(box(), { key: "ArrowUp" });
    expect(box().value).toBe("short");
    fireEvent.keyDown(box(), { key: "ArrowUp" });
    expect(box().value).toBe("line a\nline b");
    fireEvent.keyDown(box(), { key: "ArrowDown" }); // the caret is on the last line, but browsing goes on from anywhere
    expect(box().value).toBe("short");
    await act(async () => chat.newChat());
    fireEvent.change(box(), { target: { value: "" } });
    fireEvent.keyDown(box(), { key: "ArrowUp" });
    expect(box().value).toBe("");
  });

  it("pasted text is shown in grey inside the message, with a note, and stays so after a reload (#256)", async () => {
    const { chat } = await renderChat([answer("ok")]);
    const box = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
    const address = "0x000000000000000000000000000000000000dEaD";
    fireEvent.paste(box, { clipboardData: { files: [], getData: () => address } });
    fireEvent.change(box, { target: { value: `Send 0.0001 eth to ${address}` } });
    await act(async () => fireEvent.keyDown(box, { key: "Enter" }));
    const grey = document.querySelectorAll("#chat [data-pasted]");
    expect([...grey].map((e) => e.textContent)).toEqual([`Pasted: ${address}`]);
    expect(screen.getByText(/Grey text was pasted/)).toBeTruthy();
    const user = chat.items.find((i) => i.kind === "user")!;
    expect(user.kind === "user" && user.pieces[0]).toEqual({ kind: "message", parts: [{ text: "Send 0.0001 eth to ", pasted: false }, { text: address, pasted: true }] });
  });
});

describe("DebugLog", () => {
  it("in debug mode, draws each turn as a flowchart from the message to what ended it, model text as plain text", async () => {
    const server = chatServer([answer("<b>hi</b>")]);
    const { services } = await testServices(undefined, server.fetchImpl);
    const { chat } = renderWithApp(<DebugLog />, services);
    await act(() => services.start());
    await new Promise((r) => setTimeout(r, 0)); // the chat server's own "debug mode?" answer (offline: no) has arrived
    services.debug.enabled = true;
    await act(() => chat.send("hello"));
    const turn = document.querySelector("#debug-trace .turn");
    expect(turn?.getAttribute("data-end")).toBe("answered");
    expect(turn?.textContent).toContain("Your message");
    expect(turn?.textContent).toContain("Model call 1");
    expect(turn?.textContent).toContain("<b>hi</b>");
    expect(document.querySelector("#debug-trace b")).toBeNull();
  });

  it("records nothing when debug mode is off", async () => {
    const server = chatServer([answer("hi")]);
    const { services } = await testServices(undefined, server.fetchImpl);
    const { chat } = renderWithApp(<DebugLog />, services);
    await act(() => services.start());
    await act(() => chat.send("hello"));
    expect(chat.turns).toHaveLength(0);
    expect(document.querySelector("#debug-trace .turn")).toBeNull();
  });
});

describe("Verdict", () => {
  const flag = { ...cleanVerdict, verdict: "FLAG" as const, findings: [{ id: "f1", severity: "flag", page: 0, reason: "tiny text" }] };

  it("shows the reader's verdict with the hooks whassup-world reads, and pages counted from 1", () => {
    const { container } = render(<Verdict verdict={flag} onContinue={() => {}} expired={false} />);
    expect(container.querySelector("article.verdict .badge")?.textContent).toBe("FLAG");
    expect(container.textContent).toContain("flag (page 1): tiny text");
    expect(screen.getByRole("button", { name: "Continue anyway" }).dataset.action).toBe("continue");
  });

  it("a saved (expired) flag offers no Continue; a confirmed one says so", () => {
    const { container, rerender } = render(<Verdict verdict={flag} expired />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(container.textContent).toContain("This check has expired.");
    rerender(<Verdict verdict={{ ...flag, confirmed: true }} expired={false} />);
    expect(container.textContent).toContain("You chose to continue with this document.");
  });
});

describe("Verdict: where a finding is", () => {
  URL.revokeObjectURL ??= () => {}; // jsdom has none
  const reject = { ...cleanVerdict, verdict: "REJECT" as const,
    findings: [{ id: "hidden_text", severity: "reject", page: 0, reason: "Page 1 hides payment details.", step: "compare", crop: 3 }] };

  it("shows a small cut-out that opens large and closes back to small", async () => {
    const { services } = await testServices();
    const crop = vi.spyOn(services.documents, "crop").mockResolvedValue("blob:where");
    renderWithApp(<Verdict verdict={reject} expired={false} />, services);
    const thumb = await screen.findByRole("button", { name: "Show where: Blocked: Page 1 hides payment details." });
    expect(crop).toHaveBeenCalledWith(reject.documentId, 3);
    expect(thumb.dataset.action).toBe("show-where");
    const dialog = document.querySelector("dialog")!;
    expect(dialog.open).toBe(false);
    fireEvent.click(thumb);
    expect(dialog.open).toBe(true);
    expect(within(dialog).getByRole("img", { name: /^Where on the page/ }).getAttribute("src")).toBe("blob:where");
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(dialog.open).toBe(false);
    expect(screen.getByRole("button", { name: /^Show where/ })).toBeTruthy();
  });

  it("shows nothing extra when the cut-out cannot be fetched", async () => {
    const { services } = await testServices();
    vi.spyOn(services.documents, "crop").mockResolvedValue(null);
    const { container } = renderWithApp(<Verdict verdict={reject} expired={false} />, services);
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(container.querySelector("[data-action=show-where]")).toBeNull();
    expect(container.textContent).toContain("Page 1 hides payment details.");
  });
});

describe("Verdict: every outcome", () => {
  const show = (over: Partial<typeof cleanVerdict>, expired = false) => render(<Verdict verdict={{ ...cleanVerdict, ...over }} onContinue={over.verdict === "FLAG" ? () => {} : undefined} expired={expired} />).container;

  it("REJECT shows the verdict and each reason with its page, and no Continue", () => {
    const view = show({ verdict: "REJECT", findings: [{ id: "f1", severity: "reject", page: 0, reason: "hidden white text" }] });
    expect(view.querySelector(".badge")?.textContent).toBe("REJECT");
    expect(view.textContent).toContain("reject (page 1): hidden white text");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("PASS shows the badge only", () => {
    const view = show({});
    expect(view.querySelector(".badge")?.textContent).toBe("PASS");
    expect(view.querySelector("dd")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    expect(view.textContent).not.toContain("Removed:");
    expect(view.textContent).not.toContain("container");
  });

  it("shows labels and reasons as text, never as markup", () => {
    const view = show({ label: "<b>x</b>.pdf", verdict: "FLAG", findings: [{ id: "f", severity: "flag", page: 1, reason: "<img src=x>" }] });
    expect(view.querySelector("img, b")).toBeNull();
    expect(view.textContent).toContain("<b>x</b>.pdf");
    expect(view.textContent).toContain("flag (page 2): <img src=x>");
  });

  it("shows a finding as Blocked or Warning and its one line, never its step", () => {
    const view = show({ verdict: "REJECT", removed: { hiddenItems: 3 }, findings: [
      { id: "hidden_text", severity: "reject", page: 0, reason: "Page 1 hides payment details or instructions.", step: "compare" },
      { id: "known_scam", severity: "flag", page: 1, reason: "Page 2 links to known scam sites.", step: "links" },
    ] });
    expect([...view.querySelectorAll("li")].map((li) => li.firstChild?.textContent)).toEqual([
      "Blocked: Page 1 hides payment details or instructions.", "Warning: Page 2 links to known scam sites."]);
    // Each line has what it means in plain words under it.
    expect([...view.querySelectorAll("li .finding-hint")].map((p) => p.textContent)).toEqual([
      expect.stringContaining("a person can't see it"), "A link goes to a site on the scam list."]);
    expect(view.textContent).not.toContain("compare");
    expect(view.textContent).not.toContain("Removed:");
  });

  it("notes a link whose reputation was not checked, and only for links", () => {
    expect(show({ kind: "link", label: "https://e.com", reputation: "not_run" }).textContent).toContain("Link reputation not checked (no API key)");
    expect(show({ reputation: "not_run" }).textContent).not.toContain("Link reputation not checked");
  });
});

describe("chat items the app writes", () => {
  async function renderItems(items: ChatItem[]) {
    const { services } = await testServices();
    const chat = new ChatModel(services);
    chat.items = items;
    const choose = vi.spyOn(chat, "choose").mockImplementation(() => {});
    const none = vi.spyOn(chat, "chooseNone").mockImplementation(() => {});
    renderWithApp(<ChatView onReview={() => {}} onConnect={() => {}} onAction={() => {}} />, services, chat);
    return { choose, none };
  }
  const TWO = [
    { label: "0.055 ETH", reply: "0.055 ETH" },
    { label: "55 ETH", reply: "55 ETH" },
  ];

  it("answer choices are app-written buttons that send the reply; None of these sends nothing", async () => {
    const { choose, none } = await renderItems([{ id: "1", kind: "choices", group: "c1", rows: [{ key: "amount-0", kind: "amount", choices: TWO, input: "amount" }], picked: {}, typed: [], calls: [] }]);
    const message = document.querySelector(".msg-system")!;
    expect(message.querySelectorAll('[data-action="choose"]')).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "55 ETH" }));
    expect(choose).toHaveBeenCalledWith("1", "c1", "amount-0", "55 ETH");
    const noneButton = screen.getByRole("button", { name: "None of these" });
    expect(noneButton.dataset).toMatchObject({ action: "choose-none", group: "c1" });
    fireEvent.click(noneButton);
    expect(none).toHaveBeenCalledWith("1", "c1");
  });

  it("a document question says the pairing is unknown; a single document payment shows the full payment and Not now", async () => {
    const A = "0x000000000000000000000000000000000000c0de";
    await renderItems([
      { id: "1", kind: "choices", group: "c1", rows: [{ key: "document", kind: "document", choices: TWO }], picked: {}, typed: [], calls: [] },
      { id: "2", kind: "choices", group: "c2", rows: [{ key: "document", kind: "document-single", choices: [{ label: "0.80 ETH → 0x0000…c0de", reply: `Pay 0.80 ETH to ${A}` }] }], picked: {}, typed: [], calls: [] },
    ]);
    const [doc, single] = [...document.querySelectorAll(".msg-system")];
    expect(doc!.textContent).toContain("cannot tell which amount belongs to which address");
    expect(doc!.querySelector('[data-action="choose"]')?.getAttribute("data-kind")).toBe("document");
    expect(single!.querySelector('[data-action="choose"]')?.textContent).toBe(`Pay 0.80 ETH to ${A}`);
    expect(single!.querySelector('[data-action="choose"]')?.getAttribute("data-kind")).toBe("document-single");
    expect(single!.textContent).toContain("nothing is sent until you approve it");
    expect(screen.getByRole("button", { name: "Not now" })).toBeTruthy();
  });

  it("a document verdict never prints the document id", async () => {
    await renderItems([{ id: "1", kind: "document", verdict: { ...cleanVerdict, verdict: "REJECT" }, documentId: cleanVerdict.documentId }]);
    expect(document.getElementById("chat")!.textContent).not.toContain(cleanVerdict.documentId);
    expect(document.getElementById("chat")!.textContent).not.toContain("Document ID");
  });
});
