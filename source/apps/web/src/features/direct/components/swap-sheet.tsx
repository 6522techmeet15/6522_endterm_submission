import { useState } from "react";
import { Dialog } from "@/components/ui/dialog";
import { Segmented } from "@/components/ui/segmented";
import { DirectView } from "./direct";

const PRICE = [
  ["now", "Now"],
  ["limit", "At my price"],
] as const;

/** Swap now on Uniswap at a protected price, or at the user's own price as a CoW limit order. */
export function SwapSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [price, setPrice] = useState<"now" | "limit">("now");
  return (
    <Dialog id="swap-sheet" open={open} onClose={onClose} title="Swap" size="md">
      {open && (
        <div className="grid gap-5 px-[26px] pt-4 pb-[26px]">
          <Segmented label="Price" options={PRICE} value={price} onChange={setPrice} />
          <div hidden={price !== "now"}>
            <DirectView mode="swap" onProposed={onClose} />
          </div>
          <div hidden={price !== "limit"}>
            <DirectView mode="limit" />
          </div>
        </div>
      )}
    </Dialog>
  );
}
