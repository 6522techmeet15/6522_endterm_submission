import type { ReactNode } from "react";
import { NETWORK, TOKENS } from "@/lib/config";

export const FIELD_CLASS =
  "min-h-12 min-w-0 rounded-[14px] bg-well px-4 text-ink outline-none placeholder:text-ink-3 focus-visible:ring-2 focus-visible:ring-jade aria-invalid:ring-2 aria-invalid:ring-coral";

/** A labelled field. With `error`, the message replaces the hint; give the input aria-invalid and aria-describedby={errorId(id)}. */
export function Field({ id, label, children, hint, error }: { id: string; label: string; children: ReactNode; hint?: ReactNode; error?: string | null | undefined }) {
  return (
    <div className="grid min-w-0 content-start gap-1.5">
      <label htmlFor={id} className="text-[14px] text-ink-3">
        {label}
      </label>
      {children}
      {error ? (
        <p id={errorId(id)} className="text-[13.5px] text-coral">
          {error}
        </p>
      ) : (
        hint
      )}
    </div>
  );
}

export const errorId = (id: string) => `${id}-error`;

/** The aria attributes of an input whose Field may show an error. */
export const invalidProps = (id: string, error: string | null | undefined) => (error ? { "aria-invalid": true, "aria-describedby": errorId(id) } : {});

export const Hint = ({ id, children }: { id?: string; children: ReactNode }) => (
  <p id={id} className="text-[13.5px] text-ink-3">
    {children}
  </p>
);

/** The network's own currency and the trusted tokens, as <option>s. */
export const assetOptions = (nativeFirst = true) => {
  const native = <option key="ETH" value="ETH">{NETWORK.currencySymbol}</option>;
  const tokens = TOKENS.map((t) => (
    <option key={t.symbol} value={t.symbol}>
      {t.symbol}
      {t.name ? ` · ${t.name}` : ""}
    </option>
  ));
  return nativeFirst ? [native, ...tokens] : [...tokens, native];
};
