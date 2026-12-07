import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from "react";
import { useActivity } from "./activity";
import { activityKeys } from "./activityKeys";
import { backgroundWrite } from "./backgroundWrite";
import type { CachedRead, RefreshState } from "../../shared/pullRequests/pullRequests";
import type { ReviewRef } from "../../server/trpc/refs";
import { errorMessage } from "../../shared/errors";

interface ResourceOptions<T> {
  reconcile?(current: T | undefined, incoming: T): T;
}

/**
 * A resource read through a typed tRPC procedure.
 *
 * `key` identifies the resource. A review's resources start with its alias, such as `acme/app/12/status`,
 * so retrying that review's reconciliation can find them. `label` names the resource in Activity; see `resourceLabel`.
 * `activityKey` defaults to `activityKeys.load(key)`; a resource whose key a dialog can't know, such as
 * one that includes what the reader typed, passes a key the dialog can claim.
 *
 * `load` reads once. `cached` reads PR data the server answers from SQLite. The resource polls it,
 * and an explicit Retry passes `refresh`, so the server starts its shared background refresh.
 */
export type ResourceSource<T> =
  | { key: string; label: string; activityKey?: string; load(signal: AbortSignal): Promise<T> }
  | {
      key: string;
      label: string;
      activityKey?: string;
      cached(signal: AbortSignal, refresh: boolean): Promise<CachedRead<T>>;
    };

/**
 * Keep one component's copy of server data, and show its writes at once.
 *
 * `mutate` shows a change, sends it without waiting, and shows the server's answer; a failure
 * reloads the server's data and offers Retry in Activity. A read that overlaps one of this
 * resource's writes doesn't replace the shown data, so a poll can't briefly undo a change.
 * `setData` lets a stream, such as a discussion's live updates, replace the data. When the
 * source's `key` changes, reads and callbacks started for the old key change nothing.
 */
export function useResource<T>(source: ResourceSource<T> | null, options: ResourceOptions<T> = {}) {
  const key = source === null ? null : source.key;
  // Callers build the loader inline; the key, not the function's identity, decides when to reload.
  const procedure = useRef<ResourceSource<T>>(undefined);
  procedure.current = source ?? undefined;
  const cached = procedure.current !== undefined && "cached" in procedure.current;
  const [state, setState] = useState<{
    key?: string | null;
    data?: T;
    error?: string;
    loading: boolean;
    sync?: RefreshState;
  }>({ key, loading: Boolean(key) });
  const visible: typeof state = state.key === key ? state : { loading: Boolean(key) };
  const [version, setVersion] = useState(0);
  const identity = useMemo(() => ({ key }), [key]);
  const active = useRef(identity);
  active.current = identity;
  const reconcile = useRef(options.reconcile);
  reconcile.current = options.reconcile;
  // How many times `setData` changed the data. A plain read that started before a change drops
  // its answer.
  const updates = useRef(0);
  // How many writes `mutate` started; only the newest write's answer replaces the data.
  const writes = useRef(0);
  // How many writes are waiting for the server; a read that answers meanwhile drops its data.
  const sending = useRef(0);
  // Whether the next load is a background poll, which Activity doesn't show as loading.
  const quiet = useRef(false);
  // Whether the next load of cached PR data asks the server to refresh from GitHub. Only Retry
  // sets it.
  const force = useRef(false);

  /**
   * Replace the shown data, such as with a write's answer or a stream's update, unless the key
   * changed since.
   */
  const setData = useCallback(
    function setData(update: SetStateAction<T | undefined>) {
      if (active.current !== identity) return;
      updates.current++;
      setState((current) => {
        if (active.current !== identity || current.key !== key) return current;
        const next =
          typeof update === "function"
            ? (update as (current: T | undefined) => T | undefined)(current.data)
            : update;
        const data =
          next === undefined || !reconcile.current ? next : reconcile.current(current.data, next);
        return { ...current, data };
      });
    },
    [identity],
  );

  /**
   * Load again.
   *
   * For cached PR data, this also asks the server to refresh from GitHub; Activity's Retry calls
   * it.
   */
  const refresh = useCallback(
    function refresh() {
      if (active.current !== identity) return;
      quiet.current = false;
      force.current = cached;
      setVersion((current) => current + 1);
    },
    [identity, cached],
  );

  /** Routine polling reports failures without making the app look perpetually busy. */
  const refreshQuiet = useCallback(
    function refreshQuiet() {
      if (active.current !== identity) return;
      quiet.current = true;
      setVersion((current) => current + 1);
    },
    [identity],
  );
  const activityKey = useActivity({
    activityKey:
      source === null ? undefined : (source.activityKey ?? activityKeys.load(source.key)),
    label: source?.label ?? "",
    loading: visible.loading && !quiet.current,
    error: visible.error,
    retry: refresh,
  });

  /**
   * Show `update` now and send the write without making the reader wait.
   *
   * The server's answer replaces the shown data, unless a newer write to this resource started
   * meanwhile; that write's answer is the newer one. A failure reloads the server's data and stays
   * in Activity with a Retry, which shows `update` again and resends.
   *
   * Reads that overlap a write don't replace the shown data, so a poll cannot briefly undo `update`.
   */
  const mutate = useCallback(
    function mutate(
      label: string,
      update: (current: T | undefined) => T | undefined,
      send: () => Promise<T | void>,
    ) {
      backgroundWrite({
        activityKey,
        label,
        send: async () => {
          setData(update);
          const write = ++writes.current;
          sending.current++;
          try {
            const result = await send();
            if (result !== undefined && write === writes.current) setData(result);
          } finally {
            sending.current--;
          }
        },
        failed: refreshQuiet,
      });
    },
    [identity, activityKey, setData, refreshQuiet],
  );

  useEffect(() => {
    quiet.current = false;
  }, [key]);
  useEffect(() => {
    if (!key) {
      setState({ key, loading: false });
      return;
    }
    const controller = new AbortController();
    setState((current) => ({ ...(current.key === key ? current : {}), key, loading: true }));
    let timer: ReturnType<typeof setTimeout>;
    const refreshRemote = cached && force.current;
    force.current = false;
    void load(refreshRemote);

    /** Cached resources poll SQLite only; explicit Retry asks the shared backend refresh to run. */
    async function load(refresh = false) {
      if (cached && !refresh && document.visibilityState === "hidden") {
        timer = setTimeout(() => void load(), 3000);
        return;
      }
      const started = updates.current;
      const startedWrites = writes.current;
      try {
        const { data, sync } = await read(refresh, controller.signal);
        if (controller.signal.aborted || active.current !== identity) return;
        const error = sync?.error
          ? `${sync.updatedAt ? `Last refreshed ${new Date(sync.updatedAt).toLocaleTimeString()}. ` : ""}GitHub refresh failed: ${sync.error}`
          : undefined;
        // A write's answer, or the reload after it fails, is newer than a read that overlapped it.
        const overlapped = sending.current > 0 || writes.current !== startedWrites;
        setState((current) => {
          if (controller.signal.aborted || active.current !== identity) return current;
          let shown = current.data;
          // No data means the server has saved nothing yet, so keep what is shown.
          if (data !== undefined && !overlapped) {
            if (reconcile.current) shown = reconcile.current(current.data, data);
            else if (started === updates.current) shown = data;
          }
          return {
            key,
            data: shown,
            // With nothing saved yet, the resource is loading while the server refreshes.
            loading: data === undefined && Boolean(sync?.refreshing),
            error,
            sync,
          };
        });
        if (cached) timer = setTimeout(() => void load(), sync?.refreshing ? 1000 : 3000);
      } catch (cause) {
        if (!controller.signal.aborted && active.current === identity) {
          setState((current) => ({
            ...current,
            key,
            error: errorMessage(cause),
            loading: false,
          }));
          if (cached) timer = setTimeout(() => void load(), 3000);
        }
      }
    }

    /** Read through the procedure. Cached PR data has no `data` until the server saves some. */
    async function read(
      refresh: boolean,
      signal: AbortSignal,
    ): Promise<{ data?: T; sync?: RefreshState }> {
      const source = procedure.current!;
      if ("cached" in source) return source.cached(signal, refresh);
      return { data: await source.load(signal) };
    }
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [key, version, cached]);
  useEffect(() => {
    /**
     * Read again after the reader retries this review's failed reconciliation job, if this read
     * failed.
     */
    function retryReconciliation(event: Event) {
      if (state.error && key?.startsWith(`${(event as CustomEvent<string>).detail}/`)) refresh();
    }
    window.addEventListener("biff-reconciliation-retry", retryReconciliation);
    return () => window.removeEventListener("biff-reconciliation-retry", retryReconciliation);
  }, [key, state.error]);
  return {
    ...visible,
    setData,
    mutate,
    refresh,
    refreshQuiet,
    activityKey,
    version,
  };
}

/**
 * The newer of two copies by their server `version`, whatever order they arrived in.
 *
 * `incoming` wins a tie, and when `current` has no version. `current` wins when only it has one.
 */
export function latestVersion<T extends { version?: number }>(
  current: T | undefined,
  incoming: T,
): T {
  return current?.version !== undefined &&
    (incoming.version === undefined || current.version > incoming.version)
    ? current
    : incoming;
}

/**
 * Name a resource in Activity by what it loads and, for a PR, which PR.
 *
 * I.e. `resourceLabel("Load review progress", { repo: "acme/app", number: 12 })` is
 * `Load review progress · acme/app #12`. Local reviews add nothing, because the page already names them.
 */
export function resourceLabel(action: string, review?: ReviewRef): string {
  return review && "repo" in review ? `${action} · ${review.repo} #${review.number}` : action;
}
