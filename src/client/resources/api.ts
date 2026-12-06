import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from "react";
import { useActivity } from "./activity";
import { activityKeys } from "./activityKeys";
import { backgroundWrite } from "./backgroundWrite";
import type { CachedRead, PullRequestSync } from "../../shared/types";
import type { ReviewRef } from "../../server/trpc/refs";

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
 * `load` reads once. `cached` reads a saved PR projection: the resource polls it, and an explicit
 * Retry passes `refresh` so the server starts its shared background refresh.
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
 * Own the last acknowledged snapshot; features project optimistic intent over this data.
 *
 * Reads retain same-resource data, reject obsolete requests, and share reconciliation with
 * mutation receipts and stream events. A source change invalidates old callbacks as well as loads.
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
    sync?: PullRequestSync;
  }>({ key, loading: Boolean(key) });
  const visible: typeof state = state.key === key ? state : { loading: Boolean(key) };
  const [version, setVersion] = useState(0);
  const identity = useMemo(() => ({ key }), [key]);
  const active = useRef(identity);
  active.current = identity;
  const reconcile = useRef(options.reconcile);
  reconcile.current = options.reconcile;
  const updates = useRef(0);
  const writes = useRef(0);
  const sending = useRef(0);
  const quiet = useRef(false);
  const force = useRef(false);

  /** Apply receipts or stream snapshots only to the resource that started the operation. */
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

  /** Only explicit Retry requests remote revalidation of cached PR data. */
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
        const { data, status, sync } = await read(refresh, controller.signal);
        if (controller.signal.aborted || active.current !== identity) return;
        const error = sync?.error
          ? `${sync.updatedAt ? `Last refreshed ${new Date(sync.updatedAt).toLocaleTimeString()}. ` : ""}GitHub refresh failed: ${sync.error}`
          : undefined;
        // A write's answer, or the reload after it fails, is newer than a read that overlapped it.
        const overlapped = sending.current > 0 || writes.current !== startedWrites;
        // An unversioned read started before an acknowledgement is not evidence of newer state.
        setState((current) => {
          if (controller.signal.aborted || active.current !== identity) return current;
          let snapshot = current.data;
          if (status !== 202 && !overlapped) {
            if (reconcile.current) snapshot = reconcile.current(current.data, data);
            else if (started === updates.current) snapshot = data;
          }
          return {
            key,
            data: snapshot,
            loading: status === 202 && Boolean(sync?.refreshing),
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
            error: cause instanceof Error ? cause.message : String(cause),
            loading: false,
          }));
          if (cached) timer = setTimeout(() => void load(), 3000);
        }
      }
    }

    /**
     * Read through the procedure, reporting HTTP-style status codes.
     *
     * A cached procedure without `data` means nothing is saved yet, which the old URLs reported as 202,
     * so the shared code above keeps the last snapshot and shows loading while it refreshes.
     */
    async function read(
      refresh: boolean,
      signal: AbortSignal,
    ): Promise<{ data: T; status: number; sync?: PullRequestSync }> {
      const source = procedure.current!;
      if ("cached" in source) {
        const result = await source.cached(signal, refresh);
        // A 202 never replaces the snapshot, so its placeholder data is not read.
        return result.data === undefined
          ? { data: undefined as T, status: 202, sync: result.sync }
          : { data: result.data, status: 200, sync: result.sync };
      }
      return { data: await source.load(signal), status: 200 };
    }
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [key, version, cached]);
  useEffect(() => {
    /** Failed state reads can resume after the shared reconciliation prerequisite is retried. */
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

/** Explicit server revisions take precedence over fetch, stream, and mutation arrival order. */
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
