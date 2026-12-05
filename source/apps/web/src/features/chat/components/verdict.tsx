import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { findingHint, findingLine, type StoredVerdict } from "@/features/documents/lib/documents";
import { cx } from "@/lib/utils";
import { useServicesIfAny } from "@/providers/services-provider";

/** Only the first findings are shown (with their pictures); the rest would only make the card longer. */
const SHOWN_FINDINGS = 2;

const VERDICT_TONES ={ PASS: "bg-jade-soft text-jade", FLAG: "bg-amber-soft text-amber", REJECT: "bg-coral-soft text-coral" } as const;

/** A document reader verdict: badge, the first two reasons, and "Continue anyway" for a FLAG checked in this page load. */
export function Verdict({
  verdict: v,
  busy,
  onContinue,
  onRemove,
  expired,
}: {
  verdict: StoredVerdict;
  busy?: boolean | undefined;
  onContinue?: (() => void) | undefined;
  onRemove?: () => void;
  expired: boolean;
}) {
  return (
    <article className={`verdict verdict-${v.verdict.toLowerCase()} grid w-full min-w-0 gap-2.5`}>
      <div className="flex items-start justify-between gap-3">
        <h3 className="min-w-0 font-semibold [overflow-wrap:anywhere]">{v.label}</h3>
        <div className="flex shrink-0 items-center gap-2">
          <span
            className={cx(
              'badge rounded-full px-2.5 py-0.5 text-[13px] font-semibold',
              VERDICT_TONES[v.verdict],
            )}
          >
            {v.verdict}
          </span>
          {onRemove && (
            <button
              type="button"
              aria-label={`Remove ${v.label}`}
              onClick={onRemove}
              className="grid size-6 place-items-center rounded-full text-ink-3 hover:bg-hair hover:text-ink"
            >
              <Icon name="x" className="size-3.5" />
            </button>
          )}
        </div>
      </div>
      {v.findings.length > 0 && (
        <ul className="grid list-disc gap-1 pl-5 text-ink-2">
          {v.findings.slice(0, SHOWN_FINDINGS).map((f, i) => (
            <li key={i}>
              {findingLine(f)}
              {findingHint(f) && <p className="finding-hint mt-0.5 text-[13px] text-ink-3">{findingHint(f)}</p>}
              {f.crop && v.documentId && <FindingCrop documentId={v.documentId} n={f.crop} line={findingLine(f)} />}
            </li>
          ))}
        </ul>
      )}
      {v.findings.length > SHOWN_FINDINGS && (
        <p className="finding-more text-[13px] text-ink-3">
          {v.findings.length - SHOWN_FINDINGS === 1 ? "1 more problem was found." : `${v.findings.length - SHOWN_FINDINGS} more problems were found.`}
        </p>
      )}
      <div className="grid gap-1 text-[13.5px] text-ink-3 empty:hidden">
        {v.kind === "link" && v.reputation === "not_run" && <p>Link reputation not checked (no API key)</p>}
        {v.kind === "link" && v.reputation === "bad" && <p>Link reputation: flagged as bad</p>}
        {v.verdict === "FLAG" && v.confirmed && <p>You chose to continue with this document.</p>}
        {v.verdict === "FLAG" && !v.confirmed && expired && <p>This check has expired. Attach the document again to continue.</p>}
      </div>
      {onContinue && (
        <div className="flex gap-2">
          <Button label="Continue anyway" variant="caution" size="sm" disabled={busy} data-action="continue" onClick={onContinue} />
        </div>
      )}
    </article>
  );
}

/** A small picture of where a finding is on the page; a click shows it large until the user closes it. */
function FindingCrop({ documentId, n, line }: { documentId: string; n: number; line: string }) {
  const documents = useServicesIfAny()?.documents;
  const [url, setUrl] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let made: string | null = null;
    let live = true;
    void documents?.crop(documentId, n).then((u) => {
      if (live) setUrl((made = u));
      else if (u) URL.revokeObjectURL(u);
    });
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [documents, documentId, n]);
  if (!url) return null;
  return (
    <>
      <button
        type="button"
        data-action="show-where"
        aria-label={`Show where: ${line}`}
        onClick={() => setOpen(true)}
        className="mt-1.5 block max-w-full overflow-hidden rounded-lg border border-hair bg-white hover:border-ink-3"
      >
        <img src={url} alt="" className="h-14 w-auto max-w-full object-contain object-left" />
      </button>
      <Dialog open={open} onClose={() => setOpen(false)} title="Where the reader found this" subtitle={line} size="lg">
        <div className="px-6 pb-6">
          <img src={url} alt={`Where on the page: ${line}`} className="w-full rounded-xl border border-hair bg-white" />
        </div>
      </Dialog>
    </>
  );
}
