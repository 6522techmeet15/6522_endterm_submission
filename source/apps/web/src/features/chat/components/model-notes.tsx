import { useEffect } from "react";
import { OpenWindowButton } from "@/features/system/components/private-window";
import { Button } from "@/components/ui/button";
import { PRIVATE_CONNECTION_NOTE, PRIVATE_WINDOW_NOTE, zkapiClientNote } from "@/features/chat/lib/chat-loop";
import { ethpsClientNote } from "@/features/system/lib/zkapi";
import { useChanges, useServices } from "@/providers/services-provider";

/** Under the chat box: whether the private connection works, the private window, and whether the zkAPI client
 * answers. Who can see the user's address is in Settings. */
export function ModelNotes() {
  const { model } = useServices();
  useChanges(model.changes);
  // The client can be started or stopped while the page is open: look again every few seconds.
  const zkapi = model.route === "zkapi";
  useEffect(() => {
    if (!zkapi) return;
    const timer = setInterval(() => void model.refreshZkapi(), 10_000);
    return () => clearInterval(timer);
  }, [zkapi, model]);
  // The same for the private connection (Tor), whenever one is set (#260), and while the user's OK is on, so it
  // ends as soon as the connection works again.
  const watched = model.privateConnection === "ok" || model.privateConnection === "down" || model.directRelay;
  useEffect(() => {
    if (!watched) return;
    const timer = setInterval(() => void model.refreshPrivate(), 10_000);
    return () => clearInterval(timer);
  }, [watched, model]);
  const down = model.privateConnection === "down";
  // Tor is set up, but this is not the private window: MetaMask and the page's own requests go around it.
  const normalWindow = !model.privateWindow && (model.privateConnection === "ok" || down);
  // The client ETHPS runs says what it still needs (Settings > zkAPI); a client the user runs, only whether it answers.
  // ETHPS runs only the chat's client: one the user runs for routing or the intent judge (#298) keeps its own note.
  const ethps = model.ethpsZkapi ? ethpsClientNote(model.ethpsZkapi, model.zkapi?.fallback === "local") : null;
  const userLane = model.zkapi?.lane === "route" || model.zkapi?.lane === "judge";
  const zkapiNote = ethps === null || (!ethps && userLane) ? zkapiClientNote(model.zkapi) : ethps;
  return (
    <div className="grid gap-1 px-5 text-[13px] text-ink-3 empty:hidden">
      {down && (
        <div id="private-connection-note" role="alert" className="flex flex-wrap items-center gap-2 text-coral">
          <span>{PRIVATE_CONNECTION_NOTE}</span>
          {model.directRelay ? (
            <span data-direct-relay="on">Balances and other wallet reads now go without hiding your address until it works again. Payments still wait for it.</span>
          ) : (
            <Button label="Let balances and wallet reads go without it for now (never payments)" size="sm" variant="ghost" data-action="allow-direct-relay" onClick={() => model.allowDirectRelay()} />
          )}
        </div>
      )}
      {normalWindow && (
        <div className="flex flex-wrap items-start gap-2">
          <p id="private-window-note">{PRIVATE_WINDOW_NOTE}</p>
          <OpenWindowButton mode="tor" />
        </div>
      )}
      {zkapiNote && <p id="zkapi-client-note" role="alert" className="text-coral">{zkapiNote}</p>}
    </div>
  );
}
