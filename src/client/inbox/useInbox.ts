import { useCallback, useEffect, useRef, useState } from "react";
import type { InboxList, InboxTab } from "../../shared/inbox/inbox";
import { useActivity } from "../resources/activity";
import { activityKeys } from "../resources/activityKeys";
import { useResourceEvents } from "../resources/resourceEvents";
import { trpc } from "../resources/trpc";
import { errorMessage } from "../../shared/errors";

/**
 * Poll the local snapshot without clearing the currently displayed list.
 *
 * GitHub refresh cadence and deduplication belong to the backend, not individual browser tabs.
 */
export function useInbox(tab: InboxTab, archived = false) {
  const key = `${tab}:${archived}`;
  const [saved, setSaved] = useState<{ key: string; list?: InboxList; error?: string }>();
  const loader = useRef<(force?: boolean) => Promise<void>>(async () => {});
  // A load that started before an optimistic update would show the old state, so updates retire it.
  const sequence = useRef(0);
  const list = saved?.key === key ? saved.list : undefined;
  const error = saved?.key === key ? (saved.error ?? "") : "";
  const reload = useCallback(function reload() {
    return loader.current();
  }, []);
  useActivity({
    activityKey: activityKeys.inbox(tab),
    label: "Refresh PR inbox",
    loading: !list || list.refreshing,
    error: error || list?.error,
    retry: () => void loader.current(true),
  });

  /** Show a change before the server has it; the next load shows what the server saved. */
  const update = useCallback(
    function update(change: (list: InboxList) => InboxList) {
      sequence.current++;
      setSaved((previous) =>
        previous?.key === key && previous.list
          ? { ...previous, list: change(previous.list) }
          : previous,
      );
    },
    [key],
  );

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();

    /**
     * Load the tab's list, keeping the shown rows meanwhile.
     *
     * An answer to an older request is dropped.
     */
    async function load(force = false) {
      const current = ++sequence.current;
      try {
        const list = force
          ? await trpc.inbox.refresh.mutate({ tab, archived }, { signal: controller.signal })
          : await trpc.inbox.list.query({ tab }, { signal: controller.signal });
        if (!cancelled && current === sequence.current) {
          setSaved({ key, list });
        }
      } catch (cause) {
        if (!cancelled && current === sequence.current)
          setSaved((previous) => ({
            key,
            list: previous?.key === key ? previous.list : undefined,
            error: errorMessage(cause),
          }));
      }
    }

    // Focus reads SQLite and lets the backend's due-time/cooldown policy decide whether to sync.
    // Only an explicit Refresh or Retry should bypass that policy.
    loader.current = load;
    void load();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [tab, archived]);
  useResourceEvents(reload, "biff-comment-reads", 3000);

  return { data: list, error, reload, update, refresh: () => loader.current(true) };
}
