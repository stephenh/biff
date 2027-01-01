import { useCallback, useEffect, useRef, useState } from "react";
import type { InboxFilter, InboxList, InboxTab } from "../../../shared/prs/inbox/inbox";
import { useActivity } from "../../resources/activity";
import { activityKeys } from "../../resources/activityKeys";
import { useResourceEvents } from "../../resources/resourceEvents";
import { trpc } from "../../resources/trpc";
import { errorMessage } from "../../../shared/errors";
import { showsArchived } from "./visibleInboxRows";

/**
 * Load one inbox tab's list, and poll the server for changes while the browser tab is visible.
 *
 * The list has archived PRs only when `mode` shows them. When a new `mode` changes that, `data` is
 * undefined until the new list loads. Otherwise, the current rows stay on screen while the list
 * reloads. The server decides when to sync with GitHub, so more browser tabs don't cause more syncs.
 */
export function useInbox(tab: InboxTab, mode: InboxFilter) {
  const archived = showsArchived(mode);
  const key = `${tab}:${archived}`;
  const [saved, setSaved] = useState<{ key: string; list?: InboxList; error?: string }>();
  const loader = useRef<(sync?: { archived: boolean }) => Promise<void>>(async () => {});
  // A load that started before an optimistic update would show the old state, so updates retire it.
  const sequence = useRef(0);
  // The server's version of the shown list. It is undefined when the next load must download the
  // list: before the first load for this `key`, and after `update` changes the list in the browser.
  const version = useRef<string>(undefined);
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
    // With `archived`, the sync reads the tab's whole archive from GitHub. That is slow, so Retry
    // asks for it only on Archived. On All, Retry syncs the same PRs as on the other filters.
    retry: () => void loader.current({ archived: mode === "archived" }),
  });

  /** Show a change before the server has it; the next load shows what the server saved. */
  const update = useCallback(
    function update(change: (list: InboxList) => InboxList) {
      sequence.current++;
      // If the write fails, the server's version stays the same. A load that sent this version would
      // then keep the failed change. Clear the version so the next load downloads the list.
      version.current = undefined;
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
    // The newest load's sequence number while that load waits for its answer, otherwise undefined.
    let waiting: number | undefined;
    const controller = new AbortController();
    const request = { signal: controller.signal };
    version.current = undefined;

    /**
     * Bring the tab's list up to date, keeping the shown rows meanwhile.
     *
     * Pass `sync` to start a GitHub sync first; `sync.archived` also syncs the whole archive.
     * `load` ignores an answer if a newer load or an `update` came after its request.
     */
    async function load(sync?: { archived: boolean }) {
      const current = ++sequence.current;
      waiting = current;
      try {
        if (sync) await trpc.inbox.refresh.mutate({ tab, archived: sync.archived }, request);

        const answer = await trpc.inbox.list.query(
          { tab, archived, version: version.current },
          request,
        );
        if (cancelled || current !== sequence.current) return;
        version.current = answer.version;
        // An answer without PRs says that the shown list is current, so only its sync state changes.
        // The server's JSON leaves out an undefined `error`. Without `error: answer.error`, the
        // spread would keep the error from an earlier failed sync.
        setSaved((previous) => ({
          key,
          list:
            "prs" in answer
              ? answer
              : previous?.list && { ...previous.list, ...answer, error: answer.error },
        }));
      } catch (cause) {
        if (!cancelled && current === sequence.current)
          setSaved((previous) => ({
            key,
            list: previous?.key === key ? previous.list : undefined,
            error: errorMessage(cause),
          }));
      } finally {
        // An older load that finishes late must not end the wait for the newest one.
        if (waiting === current) waiting = undefined;
      }
    }

    /** Load again, unless the tab is hidden or the newest load is still waiting for its answer. */
    function poll() {
      // `load` ignores an answer once a newer load starts. On a slow connection, an answer can take
      // longer than the three seconds between polls. If every poll started a load, each answer
      // would arrive too late, and the list would never show.
      if (waiting === undefined && document.visibilityState === "visible") void load();
    }

    // A load without `sync` reads the server's saved list, and the server decides whether a GitHub
    // sync is due. Only Retry passes `sync`, which starts a GitHub sync right away.
    loader.current = load;
    void load();
    const timer = setInterval(poll, 3000);
    return () => {
      cancelled = true;
      clearInterval(timer);
      controller.abort();
    };
  }, [tab, archived]);
  // Load at once when the reader returns to this tab, or when any tab saves comment reads. Don't
  // wait for an earlier load, as `poll` does. The server may have answered that load before saving
  // the comment reads. Its answer would then show the old unread counts until the next poll.
  useResourceEvents(reload, "biff-comment-reads");

  return { data: list, reload, update };
}
