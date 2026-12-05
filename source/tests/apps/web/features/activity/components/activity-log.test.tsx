// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { ActivityLog } from "@/features/activity/components/activity-log";
import { activityEntry, type ActivityEntry } from "@/features/activity/lib/activity";
import { NETWORK } from "@/lib/config";
import { activityReview, TX } from "../../../fixtures";
import { renderWithApp, screen, testServices } from "../../../test-utils";

async function renderLog(rows: unknown[]) {
  const { services } = await testServices();
  const activityRemote = { list: async () => rows, save: async () => {}, clear: async () => 0 };
  return renderWithApp(<ActivityLog />, { ...services, activityRemote }).container;
}

describe("ActivityLog", () => {
  const entry: ActivityEntry = activityEntry(activityReview({ state: "confirmed", txHash: TX }));

  it("lists rows with state, time and an explorer link built from the hash", async () => {
    const view = await renderLog([entry]);
    expect(await screen.findByText("0.01 ETH to Rahul")).toBeTruthy();
    expect(screen.getByText("Confirmed")).toBeTruthy();
    const link = view.querySelector("a")!;
    expect(link.getAttribute("href")).toBe(`${NETWORK.blockExplorerUrl}/tx/${TX}`);
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("keeps the row hooks whassup-world reads: details.activity with its state badge and title in the summary", async () => {
    const view = await renderLog([entry]);
    await screen.findByText("0.01 ETH to Rahul");
    const row = view.querySelector(`details.activity#transfer-${entry.id}`)!;
    expect(row.querySelector("summary .badge")?.textContent).toBe("Confirmed");
    expect(row.querySelector("summary .activity-title")?.textContent).toBe("Rahul");
    expect(row.querySelector("summary")?.textContent).toContain("−0.01 ETH");
  });

  it("shows stored text as text, never as markup, and never links a bad hash", async () => {
    const view = await renderLog([{ ...entry, title: '<img src=x onerror="alert(1)">', reason: "<script>x</script>", tx_hash: 'javascript:alert(1)"' }]);
    expect(await screen.findByText('<img src=x onerror="alert(1)">')).toBeTruthy();
    expect(screen.getByText("<script>x</script>")).toBeTruthy();
    expect(view.querySelector("img, script, a")).toBeNull();
  });

  it("says which account each payment came from, for pages used with several wallets", async () => {
    const mm = "0x5251AaBbCcDdEeFf00112233445566778899aaBb";
    const rabby = "0xA515aAbBcCdDeEfF00112233445566778899Dc6A";
    await renderLog([
      { ...entry, id: "6f1c2a4e-0b1d-4c55-9e8f-1a2b3c4d5e61", account: mm },
      { ...entry, id: "6f1c2a4e-0b1d-4c55-9e8f-1a2b3c4d5e62", account: rabby },
      { ...entry, id: "6f1c2a4e-0b1d-4c55-9e8f-1a2b3c4d5e63", account: "" }, // recorded before accounts were kept
    ]);
    // Each row's details (a <details> element) list From: the account, when it was recorded.
    await screen.findAllByText("0.01 ETH to Rahul");
    expect(screen.getByText(mm)).toBeTruthy();
    expect(screen.getByText(rabby)).toBeTruthy();
    expect(screen.getAllByText("From")).toHaveLength(2);
  });

  it("says when there is nothing yet", async () => {
    await renderLog([]);
    expect(await screen.findByText(/^No transactions yet/)).toBeTruthy();
  });
});
