import { Address } from "@/components/ui/address";
import { CopyButton } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { ReceivePayment, useReceiveDeps } from "@/features/automations/components/receive-payment";
import type { TicketRead } from "@/features/automations/lib/claim";
import { useWalletInfo } from "@/features/wallet/hooks/use-wallet-info";
import { addressQrDataUrl } from "@/features/wallet/lib/wallet";
import { NETWORK } from "@/lib/config";

/** Receive: the user's own address to share (as a QR code and text), and a claim link to open. */
export function ReceiveSheet({ open, initialTicket, onClose }: { open: boolean; initialTicket?: TicketRead | undefined; onClose: () => void }) {
  const state = useWalletInfo();
  const deps = useReceiveDeps();
  const address = state.status === "ready" ? state.address : null;
  const qr = address ? addressQrDataUrl(address) : null;
  return (
    <Dialog id="receive-sheet" open={open} onClose={onClose} title="Receive" size="md">
      {open && (
        <div className="grid gap-6 px-[26px] pt-4 pb-[26px]">
          {address && (
            <section aria-label="Your address" className="grid justify-items-center gap-4 text-center">
              {qr && <img src={qr} alt="Your address as a QR code" className="rounded-[20px] bg-white p-2 [image-rendering:pixelated]" />}
              <Address address={address} className="max-w-[300px] justify-center" />
              <CopyButton value={address} label="Copy address" variant="secondary" />
              <p className="text-[14px] text-ink-3">Only send to this address on {NETWORK.name}.</p>
            </section>
          )}
          <section aria-label="Receive a payment" className="grid gap-4 border-t border-hair pt-6">
            <h3 className="font-semibold">Someone sent you a claim link?</h3>
            <ReceivePayment deps={deps} {...(initialTicket ? { initialTicket } : {})} />
          </section>
        </div>
      )}
    </Dialog>
  );
}
