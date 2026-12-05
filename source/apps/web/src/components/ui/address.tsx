import { cx } from "@/lib/utils";

/**
 * An address in groups of four. Every group is full ink: a lookalike (address poisoning) copies the first and
 * last characters and changes the middle, so the middle must never fade. The ends are a little bolder, as that
 * is where people start comparing. No spaces in the text, so a copy is the address.
 */
export function Address({ address, className }: { address: string; className?: string }) {
  const body = address.replace(/^0x/i, "");
  const groups = [`0x${body.slice(0, 4)}`, ...(body.slice(4).match(/.{1,4}/g) ?? [])];
  return (
    <p className={cx("flex flex-wrap gap-x-[7px] gap-y-0.5 text-[15px] tracking-[0.02em] text-ink", className)} title={address}>
      {groups.map((g, i) => (
        <span key={i} className={i === 0 || i === groups.length - 1 ? "font-semibold" : undefined}>
          {g}
        </span>
      ))}
    </p>
  );
}
