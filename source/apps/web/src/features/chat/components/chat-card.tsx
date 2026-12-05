import { Button } from "@/components/ui/button";
import { WalletRequestCard } from "@/features/automations/components/wallet-request-card";
import { useNow } from "@/features/automations/hooks/use-form";
import { cardStatus, payIn, statusLine, timeLeft } from "@/features/chat/lib/cards";
import type { CardEntry } from "@/features/sessions/lib/entries";
import { useApprovals, useChat, useServices } from "@/providers/services-provider";
import { AppMessage } from "./app-message";

/** The card's button says where its approval card stands: in front, behind it in the deck, closed, or not yet opened. */
const REVIEW_LABEL = { front: "In view", deck: "Show", closed: "Reopen" } as const;

/**
 * A card the assistant's turn left in the chat. It stays with the chat (saved), and says what its record
 * says now: a countdown with Review while it waits, then how it ended. Review works at any time; the
 * approval window keeps Approve off until the reply has ended.
 */
export function ChatCard({ entry, onReview }: { entry: CardEntry; onReview: (id: string) => void }) {
  const { core } = useServices();
  const chat = useChat();
  const approvals = useApprovals();
  const status = cardStatus(entry, core);
  const paying = status?.kind === "automatic" && status.payAt !== null;
  const now = useNow(paying ? 250 : status?.kind === "waiting" && status.expiresAt !== null ? 1000 : null);
  // A MetaMask request that left the waiting state shows its full card: results, links, what MetaMask granted.
  if (entry.card === "wallet" && status && status.kind !== "waiting" && core.automations?.requests().some((r) => r.requestId === entry.ref)) {
    return <WalletRequestCard requestId={entry.ref} />;
  }
  const ids = { "data-id": entry.ref };
  const waiting = status?.kind === "waiting";
  const place = approvals.placeOf(entry.ref);
  // In view puts its card away, as the card's own ✕ does; the others bring it to the front.
  const front = place === "front" ? approvals.current()?.item.key : undefined;
  const actions = waiting ? (
    <ReviewButton place={place} ids={ids} onReview={() => (front ? approvals.later(front) : onReview(entry.ref))} />
  ) : status?.kind === "automatic" ? (
    <Button label="Cancel" variant="ghost" size="sm" data-action="cancel" {...ids} onClick={() => chat.cancelTransfer(entry.ref)} />
  ) : null;
  return (
    <AppMessage className="msg-card" slip={waiting} actions={actions}>
      {entry.text}
      {status && (
        <span className="mt-0.5 block text-[13.5px] text-ink-3" data-card-state={status.kind}>
          {statusLine(entry, status)}
          {waiting && status.expiresAt !== null && (
            <span className="ml-1.5 font-medium text-amber" data-countdown>
              {timeLeft(status.expiresAt, now)}
            </span>
          )}
          {status.kind === "automatic" && status.payAt !== null && (
            <span className="ml-1.5 font-medium text-amber" role="status" data-pay-countdown>
              {payIn(status.payAt, now)}
            </span>
          )}
        </span>
      )}
    </AppMessage>
  );
}

function ReviewButton({ place, ids, onReview }: { place: keyof typeof REVIEW_LABEL | null; ids: { "data-id": string }; onReview: () => void }) {
  return <Button label={place ? REVIEW_LABEL[place] : "Review"} variant={place === "front" ? "secondary" : "primary"} size="sm" data-action="review" data-place={place ?? "none"} {...ids} onClick={onReview} />;
}
