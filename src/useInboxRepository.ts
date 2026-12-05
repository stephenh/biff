import { useEffect, useRef, useState } from "react";
import type { InboxQueue, QueueView } from "../shared/inbox";
import { backgroundWrite } from "./backgroundWrite";
import { trpc } from "./trpc";

/**
 * Filter a queue by repository, starting from the choice the server saved for it.
 *
 * The saved choice applies once per queue, when its first snapshot arrives, so a later refresh does
 * not undo the reader's newer choice.
 */
export function useInboxRepository(view: QueueView, queue: InboxQueue | undefined) {
  const [repository, setRepository] = useState("");
  const preferencesView = useRef("");

  useEffect(() => {
    if (!queue || preferencesView.current === view) return;
    preferencesView.current = view;
    setRepository(queue.preferences?.repository ?? "");
  }, [queue, view]);

  /** Persist preferences without waiting to apply the reader's selection. */
  function saveRepository(nextRepository: string) {
    preferencesView.current = view;
    const previous = repository;
    setRepository(nextRepository);
    backgroundWrite({
      scope: `inbox-preferences:${view}`,
      label: "Save inbox repository filter",
      send: async () => {
        await trpc.inbox.savePreferences.mutate({ view, repository: nextRepository });
      },
      failed: () => setRepository(previous),
    });
  }

  return { repository, saveRepository };
}
