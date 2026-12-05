import { useId, type ReactNode } from "react";
import { cx, orbHues } from "@/lib/utils";

const SIZES = { xs: "size-7 text-[12px]", sm: "size-9 text-[14px]", md: "size-10 text-[15px]", lg: "size-14 text-[21px]" } as const;

/**
 * An address as a flat disc: the same address always looks the same, and its colours come from every
 * character of it. With a name, its first letter sits on a soft tint of the address's colour; without one,
 * the disc shows the address's two colours side by side.
 */
export function Orb({ address, name, size = "md", className }: { address: string; name?: string | null | undefined; size?: keyof typeof SIZES; className?: string }) {
  const id = `orb${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const hues = orbHues(address);
  const letter = name?.trim().charAt(0).toUpperCase();
  const [a, b] = hues ?? [150, 150];
  return (
    <span className={cx("relative inline-grid shrink-0 place-items-center rounded-full font-display font-semibold", SIZES[size], className)} aria-hidden="true">
      <svg viewBox="0 0 40 40" className="absolute inset-0 size-full">
        {letter ? (
          <circle cx="20" cy="20" r="20" fill={hues ? `hsl(${a} 34% 87%)` : "#e3e9e6"} />
        ) : (
          <>
            <defs>
              <linearGradient id={id} x1="0" y1="0" x2="1" y2="1">
                <stop offset="0.5" stopColor={`hsl(${a} 30% 72%)`} />
                <stop offset="0.5" stopColor={`hsl(${b} 28% 56%)`} />
              </linearGradient>
            </defs>
            <circle cx="20" cy="20" r="20" fill={hues ? `url(#${id})` : "#c9d2ce"} />
          </>
        )}
      </svg>
      {letter && (
        <svg viewBox="0 0 40 40" className="absolute inset-0 size-full">
          <text x="20" y="20" textAnchor="middle" dominantBaseline="central" fontSize="17" fontWeight="600" fill={hues ? `hsl(${a} 42% 28%)` : "#4a5a54"} className="font-display">
            {letter}
          </text>
        </svg>
      )}
    </span>
  );
}

/** A round mark for something that is not an address (a swap, a revoke, a limit order). */
export function Mark({ children, size = "md" }: { children: ReactNode; size?: keyof typeof SIZES }) {
  return <span className={cx("inline-grid shrink-0 place-items-center rounded-full bg-well text-ink-2", SIZES[size])}>{children}</span>;
}
