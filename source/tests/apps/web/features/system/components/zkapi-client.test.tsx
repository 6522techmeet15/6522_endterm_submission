// @vitest-environment jsdom
// Settings' zkAPI section while no deposit is open: Add money opens by itself, and the client can take half a minute
// to give its funding address (it reads Sepolia first). The panel must never be empty, and its button must toggle it.
import { afterEach, describe, expect, it } from "vitest";
import { ZkapiSection } from "@/features/system/components/zkapi-client";
import type { ZkapiClient } from "@/features/system/lib/control";
import { cleanup, fireEvent, render, screen } from "../../../test-utils";

const ADDRESS = "0x623141bebdAd5291Bc21C7477d206A231a27665C";
const WAITING: ZkapiClient = {
  supported: true,
  installed: true,
  passwordSaved: true,
  running: true,
  port: 8787,
  funding: null,
  fundingLoading: true,
  wallet: { funded: false, balanceGwei: null, pendingSettlement: false },
};
const FUNDING = { phase: "waiting_funds", address: ADDRESS, chainId: 11155111, ethBalanceWei: "0", depositGwei: "3105841", message: "", sendWei: "3106313692892624", enough: false };

const show = (zk: ZkapiClient) => render(<ZkapiSection zk={zk} busy={false} act={() => {}} />);
const addMoney = () => screen.getByRole("button", { name: "Add money" });
const panel = () => screen.queryByRole("region", { name: "Add money to the zkAPI deposit" });

afterEach(() => cleanup());

describe("Settings: adding money to the zkAPI deposit", () => {
  it("while the client has not given its funding address, says so instead of showing an empty panel", () => {
    show(WAITING);
    expect(addMoney().getAttribute("aria-expanded")).toBe("true");
    expect(panel()?.textContent).toMatch(/Getting the funding address from the zkAPI client… .*up to a minute/);
  });

  it("when the client gave no address and is not asked any more, says what to do", () => {
    show({ ...WAITING, fundingLoading: false });
    expect(panel()?.textContent).toMatch(/did not give its funding address\. .*Restart in Settings > System/);
  });

  it("older servers send no fundingLoading: the panel still says something", () => {
    const old: ZkapiClient = { ...WAITING };
    delete (old as { fundingLoading?: boolean }).fundingLoading;
    show(old);
    expect(panel()?.textContent).toMatch(/did not give its funding address/);
  });

  it("shows the address once the client gives it", () => {
    show({ ...WAITING, fundingLoading: false, funding: FUNDING });
    expect(panel()?.textContent).toContain(ADDRESS);
    expect(panel()?.textContent).not.toMatch(/Getting the funding address/);
  });

  it("the button closes the panel that opened by itself, and opens it again", () => {
    show({ ...WAITING, fundingLoading: false, funding: FUNDING });
    expect(panel()).not.toBeNull();
    fireEvent.click(addMoney());
    expect(panel()).toBeNull();
    expect(addMoney().getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(addMoney());
    expect(panel()).not.toBeNull();
  });
});
