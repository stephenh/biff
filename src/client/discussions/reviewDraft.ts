import { useEffect, useMemo, useSyncExternalStore, type SetStateAction } from "react";
import type { ReviewDraft } from "../../shared/types";
import type { PullRequestRef } from "../../server/trpc/refs";
import { reviewAlias } from "../../shared/reviewAlias";
import { trpc } from "../resources/trpc";
import { activityKeys } from "../resources/activityKeys";
import { backgroundWrite } from "../resources/backgroundWrite";
import { subscribeDiscussion } from "../resources/resourceEvents";

export type { ReviewDraft } from "../../shared/types";
export type ReviewDraftState = ReturnType<typeof useReviewDraft>;
interface Snapshot {
  draft: ReviewDraft;
  loaded: boolean;
  /** Why the draft could not be loaded; the browser copy stays on screen. */
  storageError: string;
  /** A review is publishing, so the draft cannot change until it succeeds or fails. */
  publishing: boolean;
}
interface DraftStore {
  snapshot: Snapshot;
  listeners: Set<() => void>;
  /** The version of the newest edit the server has not confirmed, or 0 once it has. */
  pending: number;
  /** The newest version this tab sent, so the next one is always larger. */
  sent: number;
  timer?: ReturnType<typeof setTimeout>;
  loading?: Promise<void>;
}
const stores = new Map<string, DraftStore>();
const saveDelayMs = 300;

/**
 * Share one durable PR draft across the inbox, diff viewer, modal dismissal, and head changes.
 *
 * Typing shows at once and saves the whole draft shortly after. Each save carries the time it was
 * made as its version, and the server ignores a save older than the one it holds. So saves need no
 * ordering here, and with two tabs the last save wins. Until the server confirms the newest edit,
 * the browser keeps a copy, so closing the tab or a failed save cannot lose text.
 */
export function useReviewDraft(pr: PullRequestRef, commitId: string, baseCommitId?: string) {
  const alias = reviewAlias(pr);
  const store = getStore(alias, commitId);
  const snapshot = useSyncExternalStore(
    (listener) => {
      store.listeners.add(listener);
      return () => {
        store.listeners.delete(listener);
      };
    },
    () => store.snapshot,
  );
  const activityKey = activityKeys.reviewDraft(alias);
  const draft = useMemo(
    () => ({
      ...snapshot.draft,
      commitId,
      comments: snapshot.draft.comments.map((comment) => ({
        ...comment,
        needsReanchoring: Boolean(
          comment.needsReanchoring ||
          (comment.commitId && comment.commitId !== commitId) ||
          (comment.baseCommitId && baseCommitId && comment.baseCommitId !== baseCommitId),
        ),
      })),
    }),
    [snapshot.draft, commitId, baseCommitId],
  );

  useEffect(() => {
    void load().then(() => {
      if (store.pending) save();
    });
  }, [alias, commitId, baseCommitId]);

  useEffect(() => {
    /** A sync or another tab can move comments; unsaved edits here take priority until they save. */
    function refreshSavedDraft() {
      if (!store.pending) void load(true);
    }
    // Thread sync and other tabs change the discussion, which is how this draft learns its comments moved.
    const unsubscribe = subscribeDiscussion(pr, refreshSavedDraft);
    window.addEventListener("focus", refreshSavedDraft);
    /** A failed initial read must recover without discarding a browser draft. */
    function retryReconciliation(event: Event) {
      if ((event as CustomEvent<string>).detail === alias && !store.snapshot.loaded)
        void load(true);
    }
    window.addEventListener("biff-reconciliation-retry", retryReconciliation);
    return () => {
      unsubscribe();
      window.removeEventListener("focus", refreshSavedDraft);
      window.removeEventListener("biff-reconciliation-retry", retryReconciliation);
    };
  }, [alias, commitId, baseCommitId]);

  /**
   * Show the server's draft, unless this tab has edits it has not saved yet.
   *
   * A forced load reads again even when the draft is already loaded.
   */
  function load(force = false): Promise<void> {
    if (store.loading) return store.loading;
    if (store.snapshot.loaded && !force) return Promise.resolve();
    const task = trpc.pr.reviewDraft.query({ pr }).then(
      (remote) => {
        update({ ...(store.pending ? {} : { draft: remote }), loaded: true, storageError: "" });
      },
      (cause: unknown) => {
        update({
          storageError: `Could not load the review draft: ${cause instanceof Error ? cause.message : String(cause)}. Your browser copy is kept.`,
        });
      },
    );
    store.loading = task.finally(() => (store.loading = undefined));
    return store.loading;
  }

  /** Show the change now and save it shortly; a failed save keeps the text and offers Retry. */
  function setDraft(change: SetStateAction<ReviewDraft>) {
    const current = { ...store.snapshot.draft, commitId };
    const next = typeof change === "function" ? change(current) : change;
    next.comments = next.comments.map((comment) => ({
      ...comment,
      id: comment.id ?? crypto.randomUUID(),
      commitId: comment.commitId ?? commitId,
      baseCommitId:
        comment.baseCommitId ??
        (comment.commitId && comment.commitId !== commitId ? undefined : baseCommitId),
    }));
    store.pending = nextVersion();
    update({ draft: next });
    clearTimeout(store.timer);
    store.timer = setTimeout(save, saveDelayMs);
  }

  /** Save the newest edits in the background; Activity shows a failure with Retry. */
  function save() {
    clearTimeout(store.timer);
    if (!store.snapshot.loaded || !store.pending) return;
    backgroundWrite({
      id: activityKey,
      activityKey,
      label: `Review draft · ${pr.repo} #${pr.number}`,
      send: sendLatest,
    });
  }

  /**
   * Send the whole draft as it is now, and show the server's answer if nothing changed meanwhile.
   *
   * The answer carries the server's comment locations, which can move when the PR changes.
   */
  async function sendLatest(): Promise<void> {
    const version = store.pending;
    if (!version) return;
    const result = await trpc.pr.saveReviewDraft.mutate({
      pr,
      ...store.snapshot.draft,
      version,
    });
    if (store.pending !== version) return;
    store.pending = 0;
    update({ draft: result });
  }

  /** Publication must wait until the server holds every edit on screen. */
  async function flush(): Promise<void> {
    await load();
    if (!store.snapshot.loaded)
      throw new Error(
        "Your review draft has not reached Biff yet. Retry loading it before publishing; your browser copy is kept.",
      );
    clearTimeout(store.timer);
    await sendLatest();
  }

  /** Retry initial loading without replacing an unsaved browser draft. */
  async function retryLoad(): Promise<void> {
    await load(true);
    save();
  }

  /**
   * Publish with the draft locked, so what was sent is exactly what is on screen.
   *
   * The lock lifts when the request ends; a failure keeps the text for Retry.
   */
  async function publish<T>(send: () => Promise<T>): Promise<T> {
    update({ publishing: true });
    try {
      return await send();
    } finally {
      update({ publishing: false });
    }
  }

  /** Remove what GitHub published; text that changed since it was sent stays in the draft. */
  function acknowledge(sent: Pick<ReviewDraft, "body" | "comments">) {
    const current = store.snapshot.draft;
    update({
      draft: {
        ...current,
        body: current.body === sent.body ? "" : current.body,
        comments: current.comments.filter(
          (comment) =>
            !sent.comments.some((entry) => entry.id === comment.id && entry.body === comment.body),
        ),
      },
    });
  }

  /** Replace part of the shared snapshot, keep the browser copy current, and notify every view. */
  function update(change: Partial<Snapshot>) {
    store.snapshot = { ...store.snapshot, ...change };
    persistBrowser(alias, store);
    store.listeners.forEach((listener) => listener());
  }

  /** Strictly increasing per tab, even within one millisecond. */
  function nextVersion(): number {
    store.sent = Math.max(Date.now(), store.sent + 1);
    return store.sent;
  }

  return {
    draft,
    setDraft,
    storageError: snapshot.storageError,
    loaded: snapshot.loaded,
    publishing: snapshot.publishing,
    activityKey,
    flush,
    retryLoad,
    publish,
    acknowledge,
  };
}

/** Start from this browser's unsaved copy, if a save never reached the server. */
function getStore(alias: string, commitId: string): DraftStore {
  let store = stores.get(alias);
  if (store) return store;
  const saved = readBrowserCopy(alias);
  store = {
    snapshot: {
      draft: saved ?? { commitId, body: "", comments: [] },
      loaded: false,
      storageError: "",
      publishing: false,
    },
    listeners: new Set(),
    pending: saved ? Date.now() : 0,
    sent: 0,
  };
  stores.set(alias, store);
  return store;
}

/** Keep unsaved text in the browser until the server confirms it, so closing the tab cannot lose it. */
function persistBrowser(alias: string, store: DraftStore) {
  const key = `biff:review-current:${alias}`;
  try {
    if (store.pending) localStorage.setItem(key, JSON.stringify(store.snapshot.draft));
    else localStorage.removeItem(key);
  } catch {
    store.snapshot = {
      ...store.snapshot,
      storageError:
        "Could not save your browser copy. Keep this tab open until the server save succeeds.",
    };
  }
}

/**
 * A corrupt or missing copy means there is nothing unsaved to restore.
 *
 * The previous release also kept copies the server had already saved, marked
 * `browserPending: false`. Restoring one would save stale text over the server's draft.
 */
function readBrowserCopy(alias: string): ReviewDraft | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(`biff:review-current:${alias}`) || "null") as
      | (ReviewDraft & { browserPending?: boolean })
      | null;
    if (value?.browserPending === false) return undefined;
    if (value && typeof value.body === "string" && Array.isArray(value.comments)) return value;
  } catch {
    /* The server's draft is still available. */
  }
}
