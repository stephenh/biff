import { useEffect, useMemo, useSyncExternalStore, type SetStateAction } from "react";
import type { PendingReview } from "../../shared/discussions/pendingReview";
import type { PullRequestRef } from "../../server/trpc/refs";
import { reviewAlias } from "../../shared/reviewAlias";
import { trpc } from "../resources/trpc";
import { activityKeys } from "../resources/activityKeys";
import { backgroundWrite } from "../resources/backgroundWrite";
import { subscribeDiscussion } from "../resources/resourceEvents";
import { errorMessage } from "../../shared/errors";
import { isJsonObject, readJson, writeJson } from "../resources/browserStorage";

export type { PendingReview } from "../../shared/discussions/pendingReview";
export type PendingReviewState = ReturnType<typeof usePendingReview>;
interface Snapshot {
  content: PendingReview;
  loaded: boolean;
  /** Why the pending review could not be loaded; the browser copy stays on screen. */
  storageError: string;
  /** A review is publishing, so the pending review cannot change until it succeeds or fails. */
  publishing: boolean;
}
interface PendingReviewStore {
  snapshot: Snapshot;
  listeners: Set<() => void>;
  /** The version of the newest edit the server has not confirmed, or 0 once it has. */
  pending: number;
  /** The newest version this tab sent, so the next one is always larger. */
  sent: number;
  timer?: ReturnType<typeof setTimeout>;
  loading?: Promise<void>;
}
const stores = new Map<string, PendingReviewStore>();
const saveDelayMs = 300;

/**
 * The PR's pending review, shared by the inbox, the diff viewer and the review dialog.
 *
 * Typing shows at once and saves the whole pending review shortly after. Each save carries the time
 * it was made as its version, and the server ignores a save older than the one it holds. So saves
 * need no ordering here, and with two tabs the last save wins. Until the server confirms the newest
 * edit, the browser keeps a copy, so closing the tab or a failed save cannot lose text.
 */
export function usePendingReview(pr: PullRequestRef, commitId: string, baseCommitId?: string) {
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
  const activityKey = activityKeys.pendingReview(alias);
  const content = useMemo(
    () => ({
      ...snapshot.content,
      commitId,
      comments: snapshot.content.comments.map((comment) => ({
        ...comment,
        needsReanchoring: Boolean(
          comment.needsReanchoring ||
          (comment.commitId && comment.commitId !== commitId) ||
          (comment.baseCommitId && baseCommitId && comment.baseCommitId !== baseCommitId),
        ),
      })),
    }),
    [snapshot.content, commitId, baseCommitId],
  );

  useEffect(() => {
    void load().then(() => {
      if (store.pending) save();
    });
  }, [alias, commitId, baseCommitId]);

  useEffect(() => {
    /** A sync or another tab can move comments; unsaved edits here take priority until they save. */
    function refreshSaved() {
      if (!store.pending) void load(true);
    }
    // Thread sync and other tabs change the discussion, which is how this pending review learns
    // that its comments moved.
    const unsubscribe = subscribeDiscussion(pr, refreshSaved);
    window.addEventListener("focus", refreshSaved);
    /** A failed initial read must recover without discarding the browser copy. */
    function retryReconciliation(event: Event) {
      if ((event as CustomEvent<string>).detail === alias && !store.snapshot.loaded)
        void load(true);
    }
    window.addEventListener("biff-reconciliation-retry", retryReconciliation);
    return () => {
      unsubscribe();
      window.removeEventListener("focus", refreshSaved);
      window.removeEventListener("biff-reconciliation-retry", retryReconciliation);
    };
  }, [alias, commitId, baseCommitId]);

  /**
   * Show the server's pending review, unless this tab has edits it has not saved yet.
   *
   * A forced load reads again even when the pending review is already loaded.
   */
  function load(force = false): Promise<void> {
    if (store.loading) return store.loading;
    if (store.snapshot.loaded && !force) return Promise.resolve();
    const task = trpc.pr.pendingReview.query({ pr }).then(
      (remote) => {
        update({ ...(store.pending ? {} : { content: remote }), loaded: true, storageError: "" });
      },
      (cause: unknown) => {
        update({
          storageError: `Could not load the pending review: ${errorMessage(cause)}. Your browser copy is kept.`,
        });
      },
    );
    store.loading = task.finally(() => (store.loading = undefined));
    return store.loading;
  }

  /** Show the change now and save it shortly; a failed save keeps the text and offers Retry. */
  function setContent(change: SetStateAction<PendingReview>) {
    const current = { ...store.snapshot.content, commitId };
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
    update({ content: next });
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
      label: `Pending review · ${pr.repo} #${pr.number}`,
      send: sendLatest,
    });
  }

  /**
   * Send the whole pending review as it is now, and show the server's answer if nothing changed
   * meanwhile.
   *
   * The answer carries the server's comment locations, which can move when the PR changes.
   */
  async function sendLatest(): Promise<void> {
    const version = store.pending;
    if (!version) return;
    const result = await trpc.pr.savePendingReview.mutate({
      pr,
      ...store.snapshot.content,
      version,
    });
    if (store.pending !== version) return;
    store.pending = 0;
    update({ content: result });
  }

  /** Publication must wait until the server holds every edit on screen. */
  async function flush(): Promise<void> {
    await load();
    if (!store.snapshot.loaded)
      throw new Error(
        "Your pending review has not reached Biff yet. Retry loading it before publishing; your browser copy is kept.",
      );
    clearTimeout(store.timer);
    await sendLatest();
  }

  /** Retry initial loading without replacing an unsaved browser copy. */
  async function retryLoad(): Promise<void> {
    await load(true);
    save();
  }

  /**
   * Publish with the pending review locked, so what was sent is exactly what is on screen.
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

  /** Remove what GitHub published; text that changed since it was sent stays in the pending review. */
  function acknowledge(sent: Pick<PendingReview, "body" | "comments">) {
    const current = store.snapshot.content;
    update({
      content: {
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
    content,
    setContent,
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
function getStore(alias: string, commitId: string): PendingReviewStore {
  let store = stores.get(alias);
  if (store) return store;
  const saved = readBrowserCopy(alias);
  store = {
    snapshot: {
      content: saved ?? { commitId, body: "", comments: [] },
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
function persistBrowser(alias: string, store: PendingReviewStore) {
  const saved = writeJson(
    `biff:review-current:${alias}`,
    store.pending ? store.snapshot.content : undefined,
  );
  if (!saved)
    store.snapshot = {
      ...store.snapshot,
      storageError:
        "Could not save your browser copy. Keep this tab open until the server save succeeds.",
    };
}

/**
 * A corrupt or missing copy means there is nothing unsaved to restore.
 *
 * The previous release also kept copies the server had already saved, marked
 * `browserPending: false`. Restoring one would save stale text over the server's pending review.
 */
function readBrowserCopy(alias: string): PendingReview | undefined {
  // The server's pending review is still available when the copy is missing or rejected.
  return readJson(`biff:review-current:${alias}`, isUnsavedCopy);
}

/** Whether a saved value is a pending review the server hasn't saved yet. */
function isUnsavedCopy(value: unknown): value is PendingReview {
  return (
    isJsonObject(value) &&
    value.browserPending !== false &&
    typeof value.body === "string" &&
    Array.isArray(value.comments)
  );
}
