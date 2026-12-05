// @vitest-environment jsdom
import { expect, it } from "vitest";
import { MockEip1193Provider } from "../../../../../../tests/helpers/mock-eip1193.js";
import { useWalletInfo } from "@/features/wallet/hooks/use-wallet-info";
import { createServices } from "@/providers/services";
import { ServicesProvider } from "@/providers/services-provider";
import { render, screen } from "../../../test-utils";

function Probe() {
  const w = useWalletInfo();
  return <p>{w.status === "ready" ? `${w.address} ${w.balanceEth ?? "no balance"}` : w.status}</p>;
}

it("useWalletInfo shows the connected account once the services have started", async () => {
  const account = "0x0000000000000000000000000000000000000a11";
  Object.defineProperty(window, "ethereum", { value: Object.assign(new MockEip1193Provider({ account }), { isMetaMask: true }), configurable: true });
  const services = await createServices(window, (async () => Promise.reject(new TypeError("offline"))) as typeof fetch);
  services.storage.setItem("ethps.wallet-source.v1", "browser:injected"); // chosen on an earlier visit
  render(
    <ServicesProvider services={services}>
      <Probe />
    </ServicesProvider>,
  );
  expect(screen.getByText("loading")).toBeTruthy();
  await services.start();
  expect(await screen.findByText(new RegExp(account, "i"))).toBeTruthy();
});
