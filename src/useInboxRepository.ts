import { useEffect, useRef, useState } from "react";
import type { InboxList, InboxTab } from "../shared/inbox";
import { backgroundWrite } from "./backgroundWrite";
import { trpc } from "./trpc";

/**
 * Filter a list by repository, starting from the choice the server saved for it.
 *
 * The saved choice applies once per list, when its first snapshot arrives, so a later refresh does
 * not undo the reader's newer choice.
 */
export function useInboxRepository(tab: InboxTab, list: InboxList | undefined) {
  const [repository, setRepository] = useState("");
  const preferencesTab = useRef("");

  useEffect(() => {
    if (!list || preferencesTab.current === tab) return;
    preferencesTab.current = tab;
    setRepository(list.preferences?.repository ?? "");
  }, [list, tab]);

  /** Persist preferences without waiting to apply the reader's selection. */
  function saveRepository(nextRepository: string) {
    preferencesTab.current = tab;
    const previous = repository;
    setRepository(nextRepository);
    backgroundWrite({
      scope: `inbox-preferences:${tab}`,
      label: "Save inbox repository filter",
      send: async () => {
        await trpc.inbox.savePreferences.mutate({ tab, repository: nextRepository });
      },
      failed: () => setRepository(previous),
    });
  }

  return { repository, saveRepository };
}
