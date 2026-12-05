import { Callout } from "@/components/ui/callout";
import type { ReaderFoundLine } from "../lib/choices";

export function ReaderFound({ title, detail, lines }: { title: string; detail: string; lines: readonly ReaderFoundLine[] }) {
  const items = lines.map((line, i) => (
    <span key={i}>
      {line.text}
      {line.checkByEye && (
        <span data-check="by-eye" className="ml-2 inline-flex rounded-full bg-amber-soft px-2 py-0.5 text-[12.5px] font-medium text-amber">
          Check by eye
        </span>
      )}
    </span>
  ));
  return <Callout tone="neutral" title={title} body={detail} items={items} />;
}
