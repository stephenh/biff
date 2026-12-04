import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from "react";
import { useActivity } from "./activity";
import type { CachedRead, PullRequestSync } from "../shared/types";

interface ResourceOptions<T> {
  /** Poll a PR read the server caches in SQLite. Procedure sources say this with `cached` instead. */
  cached?: boolean;
  reconcile?(current: T | undefined, incoming: T): T;
}

/**
 * A resource read through a typed tRPC procedure instead of a URL.
 *
 * `key` plays the URL's role: it identifies the resource, names it in Activity, and matches
 * reconciliation retries. Use the old endpoint path so labels and retries keep working.
 *
 * `load` reads once. `cached` reads a saved PR projection: the resource polls it, and an explicit
 * Retry passes `refresh` so the server starts its shared background refresh.
 */
export type ResourceSource<T> =
  | { key: string; load(signal: AbortSignal): Promise<T> }
  | { key: string; cached(signal: AbortSignal, refresh: boolean): Promise<CachedRead<T>> };

/** Decode API errors without replacing useful jj/gh diagnostics with a generic failure. */
export async function request<T>(url: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(url, options);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status})`);
  return body as T;
}

/** `keepalive` lets a small write finish after the page hides or unloads. */
export async function post<T>(url: string, body: unknown, headers: Record<string, string> = {}, options: Pick<RequestInit, "keepalive"> = {}): Promise<T> {
  return request<T>(url, { ...options, method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
}

/**
 * Own the last acknowledged snapshot; features project optimistic intent over this data.
 *
 * Reads retain same-resource data, reject obsolete requests, and share reconciliation with
 * mutation receipts and stream events. A source change invalidates old callbacks as well as loads.
 */
export function useResource<T>(source: string | ResourceSource<T> | null, options: ResourceOptions<T> = {}) {
  const url = typeof source === "string" || source === null ? source : source.key;
  // Callers build the loader inline; the key, not the function's identity, decides when to reload.
  const procedure = useRef<ResourceSource<T>>(undefined);
  procedure.current = typeof source === "string" || source === null ? undefined : source;
  const cached = options.cached ?? (procedure.current !== undefined && "cached" in procedure.current);
  const [state, setState] = useState<{ url?: string | null; data?: T; error?: string; loading: boolean; sync?: PullRequestSync }>({ url, loading: Boolean(url) });
  const visible: typeof state = state.url === url ? state : { loading: Boolean(url) };
  const [version, setVersion] = useState(0);
  const identity = useMemo(() => ({ url }), [url]);
  const active = useRef(identity);
  active.current = identity;
  const reconcile = useRef(options.reconcile);
  reconcile.current = options.reconcile;
  const updates = useRef(0);
  const quiet = useRef(false);
  const force = useRef(false);

  /** Apply receipts or stream snapshots only to the resource that started the operation. */
  const setData = useCallback(function setData(update: SetStateAction<T | undefined>) {
    if (active.current !== identity) return;
    updates.current++;
    setState((current) => {
      if (active.current !== identity || current.url !== url) return current;
      const next = typeof update === "function" ? (update as (current: T | undefined) => T | undefined)(current.data) : update;
      const data = next === undefined || !reconcile.current ? next : reconcile.current(current.data, next);
      return { ...current, data };
    });
  }, [identity]);

  /** Only explicit Retry requests remote revalidation of cached PR data. */
  const refresh = useCallback(function refresh() {
    if (active.current !== identity) return;
    quiet.current = false; force.current = cached; setVersion((current) => current + 1);
  }, [identity, cached]);

  /** Routine polling reports failures without making the app look perpetually busy. */
  const refreshQuiet = useCallback(function refreshQuiet() {
    if (active.current !== identity) return;
    quiet.current = true; setVersion((current) => current + 1);
  }, [identity]);

  useEffect(() => { quiet.current = false; }, [url]);
  const activity = useActivity({ scope: url ? `load:${url}` : undefined, label: resourceLabel(url), loading: visible.loading && !quiet.current, error: visible.error, retry: refresh });
  useEffect(() => {
    if (!url) { setState({ url, loading: false }); return; }
    const controller = new AbortController();
    setState((current) => ({ ...(current.url === url ? current : {}), url, loading: true }));
    let timer: ReturnType<typeof setTimeout>;
    const refreshRemote = cached && force.current;
    force.current = false;
    void load(refreshRemote);

    /** Cached endpoints poll SQLite only; explicit Retry asks the shared backend refresh to run. */
    async function load(refresh = false) {
      if (cached && !refresh && document.visibilityState === "hidden") { timer = setTimeout(() => void load(), 3000); return; }
      const started = updates.current;
      try {
        const { data, status, sync } = await read(refresh, controller.signal);
        if (controller.signal.aborted || active.current !== identity) return;
        const error = sync?.error ? `${sync.updatedAt ? `Last refreshed ${new Date(sync.updatedAt).toLocaleTimeString()}. ` : ""}GitHub refresh failed: ${sync.error}` : undefined;
        // An unversioned read started before an acknowledgement is not evidence of newer state.
        setState((current) => {
          if (controller.signal.aborted || active.current !== identity) return current;
          let snapshot = current.data;
          if (status !== 202) {
            if (reconcile.current) snapshot = reconcile.current(current.data, data);
            else if (started === updates.current) snapshot = data;
          }
          return { url, data: snapshot, loading: status === 202 && Boolean(sync?.refreshing), error, sync };
        });
        if (cached) timer = setTimeout(() => void load(), sync?.refreshing ? 1000 : 3000);
      } catch (cause) {
        if (!controller.signal.aborted && active.current === identity) {
          setState((current) => ({ ...current, url, error: cause instanceof Error ? cause.message : String(cause), loading: false }));
          if (cached) timer = setTimeout(() => void load(), 3000);
        }
      }
    }

    /**
     * Read through a procedure or a URL, reporting HTTP semantics either way.
     *
     * A cached procedure without `data` means nothing is saved yet, which URLs reported as 202,
     * so the shared code below keeps the last snapshot and shows loading while it refreshes.
     */
    async function read(refresh: boolean, signal: AbortSignal): Promise<{ data: T; status: number; sync?: PullRequestSync }> {
      const source = procedure.current;
      if (source && "cached" in source) {
        const result = await source.cached(signal, refresh);
        // A 202 never replaces the snapshot, so its placeholder data is not read.
        return result.data === undefined ? { data: undefined as T, status: 202, sync: result.sync } : { data: result.data, status: 200, sync: result.sync };
      }
      if (source) return { data: await source.load(signal), status: 200 };
      const response = await fetch(url!, { signal, method: refresh ? "POST" : "GET" });
      const body = await response.json() as T & { sync?: PullRequestSync; error?: string };
      if (!response.ok) throw new Error(body.error || `Request failed (${response.status})`);
      return { data: body, status: response.status, sync: cached ? body.sync : undefined };
    }
    return () => { controller.abort(); clearTimeout(timer); };
  }, [url, version, cached]);
  useEffect(() => {
    /** Failed state reads can resume after the shared reconciliation prerequisite is retried. */
    function retryReconciliation(event: Event) {
      if (state.error && url?.startsWith(`${(event as CustomEvent<string>).detail}/`)) refresh();
    }
    window.addEventListener("biff-reconciliation-retry", retryReconciliation);
    return () => window.removeEventListener("biff-reconciliation-retry", retryReconciliation);
  }, [url, state.error]);
  return { ...visible, setData, refresh, refreshQuiet, activity, version };
}

/** Explicit server revisions take precedence over fetch, stream, and mutation arrival order. */
export function latestVersion<T extends { version?: number }>(current: T | undefined, incoming: T): T {
  return current?.version !== undefined && (incoming.version === undefined || current.version > incoming.version) ? current : incoming;
}

/** Use domain labels rather than raw API URLs in shared activity details. */
function resourceLabel(url: string | null): string {
  if (!url) return "Load data";
  const path = url.split("?")[0];
  const action = path.split("/").at(-1)!;
  const names: Record<string, string> = { review: "Load review", progress: "Load review progress", history: "Load hunk history", historical: "Load historical hunks", "follow-ups": "Load follow-ups", "comment-reads": "Load comment read state", conversation: "Load GitHub comments", discussion: "Load local comments", status: "Refresh PR status", stack: "Load PR stack", identity: "Find linked review", workspaces: "Load working copies", viewed: "Read GitHub Viewed status", metadata: "Load PR overview", mentions: "Find repository users", "failed-checks": "Load failed CI checks", "active-time": "Load review time" };
  const pr = path.match(/\/github\/pr\/([^/]+)\/([^/]+)\/(\d+)/);
  return `${names[action] ?? "Load data"}${pr ? ` · ${pr[1]}/${pr[2]} #${pr[3]}` : ""}`;
}
