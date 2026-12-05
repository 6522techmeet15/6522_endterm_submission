import { Button } from "@/components/ui/button";
import type { UnsafeRow } from "@/features/documents/lib/documents";

const listed = (rows: readonly number[]) => (rows.length === 1 ? `row ${rows[0]}` : `rows ${rows.slice(0, -1).join(", ")} and ${rows.at(-1)}`);

/** What "Pay" sends: a whole wallet request, which the topic check always reads as on-topic. No numbers in it: the
 *  page's own checks read a number the user sends as an amount, and the model knows the flagged rows from code. */
export function payText(unsafe: readonly UnsafeRow[]): string {
  return unsafe.length ? "Pay all the safe payees on this invoice, leaving out the flagged rows" : "Pay all payees on this invoice";
}
export const PAY_SOME_TEXT = "Pay rows 1 to ";

/** Why rows are left out, in one line the user reads before paying. */
function leftOut(unsafe: readonly UnsafeRow[]): string {
  const reserved = unsafe.filter((r) => r.why === "reserved").map((r) => r.row);
  const checksum = unsafe.filter((r) => r.why === "checksum").map((r) => r.row);
  return [
    reserved.length ? `${listed(reserved)} ${reserved.length === 1 ? "goes" : "go"} to a reserved system address, where ETH is lost` : "",
    checksum.length ? `${listed(checksum)} ${checksum.length === 1 ? "has an address" : "have addresses"} with a broken checksum, often a typo` : "",
  ].filter(Boolean).join("; ").replace(/^./, (c) => c.toUpperCase()) + ". They are left out; type a corrected address to pay one.";
}

/** Under an attached invoice whose rows code paired: pay the rows that are safe to pay, or start typing which rows.
 *  Typing anything else in the box works too. Each payment still gets a card to check, sent in groups of up to 10. */
export function InvoiceOptions({ rows, unsafe, disabled, onPay, onPaySome }: { rows: number; unsafe: readonly UnsafeRow[]; disabled: boolean; onPay: () => void; onPaySome: () => void }) {
  const safe = rows - unsafe.length;
  return (
    <div id="invoice-options" className="grid gap-1.5 px-2" data-rows={rows} data-unsafe={unsafe.length}>
      <div className="flex flex-wrap items-center gap-2">
        {safe >= 2 && <Button label={unsafe.length ? `Pay the ${safe} safe payees` : `Pay all ${rows} payees`} size="sm" variant="primary" disabled={disabled} data-action="pay-all-rows" onClick={onPay} />}
        <Button label="Choose rows" size="sm" variant="secondary" disabled={disabled} data-action="pay-some-rows" onClick={onPaySome} />
        <span className="text-[13.5px] text-ink-3">or type what you want below</span>
      </div>
      {unsafe.length > 0 && <p className="invoice-left-out text-[13.5px] text-amber">{leftOut(unsafe)}</p>}
    </div>
  );
}
