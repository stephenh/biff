import { useCallback, useEffect, useRef, useState } from "react";
import type { InboxQueue, QueueView } from "../shared/inbox";
import { useActivity } from "./activity";
import { useResourceEvents } from "./resourceEvents";
import { trpc } from "./trpc";

/**
 * Poll the local snapshot without clearing the currently displayed queue.
 *
 * GitHub refresh cadence and deduplication belong to the backend, not individual browser tabs.
 */
export function useInbox(view: QueueView, archived = false) {
  const key = `${view}:${archived}`;
  const [saved, setSaved] = useState<{ key: string; queue?: InboxQueue; error?: string }>();
  const loader = useRef<(force?: boolean) => Promise<void>>(async () => {});
  // A load that started before an optimistic update would show the old state, so updates retire it.
  const sequence = useRef(0);
  const queue = saved?.key === key ? saved.queue : undefined;
  const error = saved?.key === key ? (saved.error ?? "") : "";
  const reload = useCallback(function reload() {
    return loader.current();
  }, []);
  useActivity({
    scope: `inbox:${view}`,
    label: "Refresh PR inbox",
    loading: !queue || queue.refreshing,
    error: error || queue?.error,
    retry: () => void loader.current(true),
  });

  /** Show a change before the server has it; the next load shows what the server saved. */
  const update = useCallback(
    function update(change: (queue: InboxQueue) => InboxQueue) {
      sequence.current++;
      setSaved((previous) =>
        previous?.key === key && previous.queue
          ? { ...previous, queue: change(previous.queue) }
          : previous,
      );
    },
    [key],
  );

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();

    /** Keep visible rows during refreshes and reject responses from obsolete requests or tabs. */
    async function load(force = false) {
      const current = ++sequence.current;
      try {
        const queue = force
          ? await trpc.inbox.refresh.mutate({ view, archived }, { signal: controller.signal })
          : await trpc.inbox.queue.query({ view }, { signal: controller.signal });
        if (!cancelled && current === sequence.current) {
          setSaved({ key, queue });
        }
      } catch (cause) {
        if (!cancelled && current === sequence.current)
          setSaved((previous) => ({
            key,
            queue: previous?.key === key ? previous.queue : undefined,
            error: cause instanceof Error ? cause.message : String(cause),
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
  }, [view, archived]);
  useResourceEvents(reload, "biff-comment-reads", 3000);

  return { data: queue, error, reload, update, refresh: () => loader.current(true) };
}
