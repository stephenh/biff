import { useEffect, useMemo, useSyncExternalStore, type SetStateAction } from "react";
import type { ReviewDraft } from "../shared/types";
import type { PullRequestRef } from "../server/trpc/refs";
import { reviewAlias } from "../shared/reviewAlias";
import { trpc } from "./trpc";
import { backgroundWrite } from "./backgroundWrite";
import { subscribeDiscussion } from "./resourceEvents";
import { importLegacyDrafts, readOlderDrafts, readStoredDraft } from "./legacyReviewDrafts";
import {
  mergeAttachments,
  publicationResultMatches,
  sameDraftIntent,
  unpublishedComments,
} from "./reviewDraftMerge";

export type { ReviewDraft } from "../shared/types";
export type ReviewDraftState = ReturnType<typeof useReviewDraft>;
interface Snapshot {
  draft: ReviewDraft;
  confirmed: ReviewDraft;
  olderDrafts: ReviewDraft[];
  storageError: string;
  loaded: boolean;
  dirty: boolean;
}
interface DraftStore {
  snapshot: Snapshot;
  listeners: Set<() => void>;
  loading?: Promise<void>;
  /** The running save. The server checks versions, so each draft sends one save at a time. */
  saving?: Promise<void>;
  serverVersion: number;
  comparison?: string;
}
const stores = new Map<string, DraftStore>();

/**
 * Share one durable PR draft across the inbox, diff viewer, modal dismissal, and head changes.
 *
 * Browser text survives failed writes, and server versions reject stale tabs.
 *
 * The summary saves as the reader types, and each save must carry the version the last one
 * returned. So unlike other writes, a draft sends one save at a time, then the latest text.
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
  const scope = `review-draft:${alias}`;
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
    void loadDraft(pr, store, commitId, baseCommitId).then(() => {
      if (store.snapshot.loaded && store.snapshot.dirty) save();
    });
  }, [alias, commitId, baseCommitId]);

  useEffect(() => {
    /** A sync or another tab can move attachments without changing this view's mounted draft hook. */
    function refreshSavedDraft() {
      if (!store.snapshot.dirty && !store.saving)
        void loadDraft(pr, store, commitId, baseCommitId, true);
    }
    // Thread sync and other tabs change the discussion, which is how this draft learns its comments moved.
    const unsubscribe = subscribeDiscussion(pr, refreshSavedDraft);
    window.addEventListener("focus", refreshSavedDraft);
    /** A failed initial read must recover without discarding a browser draft. */
    function retryReconciliation(event: Event) {
      if ((event as CustomEvent<string>).detail === alias && !store.snapshot.loaded)
        void loadDraft(pr, store, commitId, baseCommitId, true);
    }
    window.addEventListener("biff-reconciliation-retry", retryReconciliation);
    return () => {
      unsubscribe();
      window.removeEventListener("focus", refreshSavedDraft);
      window.removeEventListener("biff-reconciliation-retry", retryReconciliation);
    };
  }, [alias, commitId, baseCommitId]);

  /** Keep the text immediately and persist in the background; failed saves never erase a draft. */
  function setDraft(update: SetStateAction<ReviewDraft>) {
    const current = { ...store.snapshot.draft, commitId };
    const next = typeof update === "function" ? update(current) : update;
    next.comments = next.comments.map((comment) => ({
      ...comment,
      id: comment.id ?? crypto.randomUUID(),
      commitId: comment.commitId ?? commitId,
      baseCommitId:
        comment.baseCommitId ??
        (comment.commitId && comment.commitId !== commitId ? undefined : baseCommitId),
    }));
    store.snapshot = { ...store.snapshot, draft: next, dirty: true };
    persistBrowser(alias, store);
    notify(store);
    if (store.snapshot.loaded) save();
  }

  /**
   * Save the browser draft in the background, keeping it if the save fails.
   *
   * A failure stays in Activity until a later save succeeds; typing or Retry starts that save.
   */
  function save() {
    if (store.saving || !store.snapshot.loaded || !store.snapshot.dirty) return;
    backgroundWrite({
      id: scope,
      scope,
      label: `Review draft · ${pr.repo} #${pr.number}`,
      send: () => (store.saving ??= sendLatest().finally(() => (store.saving = undefined))),
    });
  }

  /**
   * Send the draft until the server holds its latest text, using the last acknowledged version.
   *
   * If the reader changed the draft while a save was failing, send the newer text anyway. I.e. a
   * review published during an edit's save advances the version, so that save fails, but the edit
   * still needs saving with the new version.
   */
  async function sendLatest(): Promise<void> {
    while (store.snapshot.loaded && store.snapshot.dirty) {
      const value = store.snapshot.draft;
      let result: ReviewDraft;
      try {
        result = await trpc.pr.saveReviewDraft.mutate({
          pr,
          ...value,
          version: store.serverVersion,
        });
      } catch (cause) {
        if (sameDraftIntent(store.snapshot.draft, value)) throw cause;
        continue;
      }
      const unchanged = sameDraftIntent(store.snapshot.draft, value);
      store.serverVersion = Math.max(store.serverVersion, result.version ?? 0);
      store.snapshot = {
        ...store.snapshot,
        confirmed: result,
        draft: unchanged ? result : mergeAttachments(store.snapshot.draft, result),
        dirty: !unchanged,
      };
      persistBrowser(alias, store);
      notify(store);
    }
  }

  /** Publication must wait for durable draft admission, not for unrelated background saves. */
  async function flush(): Promise<void> {
    await loadDraft(pr, store, commitId, baseCommitId);
    if (!store.snapshot.loaded)
      throw new Error(
        "Your review draft has not reached Biff yet. Retry loading it before publishing; your browser copy is kept.",
      );
    save();
    while (store.saving) await store.saving.catch(() => undefined);
    if (store.snapshot.dirty)
      throw new Error(
        "Save the review draft before publishing. Your text is kept; retry the failed save.",
      );
  }

  /** Preserve conflicting browser text as recovery before accepting another tab's saved draft. */
  async function reload(): Promise<void> {
    if (store.saving) return;
    const recovery = store.snapshot.draft;
    if (recovery.body.trim() || recovery.comments.length) {
      store.snapshot = {
        ...store.snapshot,
        olderDrafts: [...store.snapshot.olderDrafts, recovery],
      };
      try {
        localStorage.setItem(
          `biff:review-recovery:${alias}:${crypto.randomUUID()}`,
          JSON.stringify(recovery),
        );
      } catch {
        /* The in-memory recovery remains visible. */
      }
    }
    store.snapshot = { ...store.snapshot, dirty: false, loaded: false };
    await loadDraft(pr, store, commitId, baseCommitId, true);
    save();
  }

  /** Retry initial loading without replacing an unsaved browser draft. */
  async function retryLoad(): Promise<void> {
    await loadDraft(pr, store, commitId, baseCommitId, true);
    save();
  }

  /** Remove only the immutable submission; typing done during its request remains in the draft. */
  function acknowledge(sent: ReviewDraft, confirmed?: ReviewDraft) {
    const current = store.snapshot.draft;
    const before = store.snapshot.confirmed;
    const comments = unpublishedComments(current.comments, sent.comments, confirmed);
    const next = {
      ...current,
      body: current.body === sent.body ? (confirmed?.body ?? "") : current.body,
      comments,
    };
    // Only our publication may advance the write base automatically. Other-tab
    // changes still need the ordinary conflict/recovery flow, not a blanket overwrite.
    if (
      confirmed &&
      (sameDraftIntent(next, confirmed) || publicationResultMatches(before, sent, confirmed))
    )
      store.serverVersion = Math.max(store.serverVersion, confirmed.version ?? 0);
    next.version = store.serverVersion;
    store.snapshot = {
      ...store.snapshot,
      draft: next,
      confirmed: confirmed ?? next,
      dirty: confirmed ? !sameDraftIntent(next, confirmed) : false,
    };
    persistBrowser(alias, store);
    notify(store);
    save();
  }

  return {
    draft,
    setDraft,
    olderDrafts: snapshot.olderDrafts,
    storageError: snapshot.storageError,
    loaded: snapshot.loaded,
    scope,
    flush,
    reload,
    retryLoad,
    acknowledge,
  };
}

/** Initialize without writing an empty record over another mounted view's saved text. */
function getStore(alias: string, commitId: string): DraftStore {
  let store = stores.get(alias);
  if (store) return store;
  const legacy =
    readStoredDraft(`biff:review:${alias}:${commitId}`) ?? readStoredDraft(`biff:review:${alias}`);
  const draft = readStoredDraft(`biff:review-current:${alias}`) ??
    (legacy?.commitId === commitId ? legacy : undefined) ?? { commitId, body: "", comments: [] };
  const dirty = Boolean((draft as ReviewDraft & { browserPending?: boolean }).browserPending);
  store = {
    snapshot: {
      draft,
      confirmed: { commitId, version: 0, body: "", comments: [] },
      olderDrafts: readOlderDrafts(alias, commitId),
      storageError: "",
      loaded: false,
      dirty,
    },
    listeners: new Set(),
    serverVersion: draft.version ?? 0,
  };
  stores.set(alias, store);
  return store;
}

/**
 * Migrate browser-only comments additively, with stable IDs so retries cannot resurrect submitted notes.
 *
 * Server-backed pending copies retain their original edit version; loading another tab's version is not permission to overwrite it.
 */
async function loadDraft(
  pr: PullRequestRef,
  store: DraftStore,
  head: string,
  base?: string,
  force = false,
): Promise<void> {
  if (store.loading) return store.loading;
  if (store.snapshot.loaded && store.comparison === `${head}:${base}` && !force) return;
  const task = (async () => {
    try {
      const saved = await trpc.pr.reviewDraft.query({ pr });
      // Drafts that older releases kept only in this browser join the server's draft first.
      const remote = await importLegacyDrafts(
        pr,
        [store.snapshot.draft, ...store.snapshot.olderDrafts],
        saved,
        head,
        base,
      );
      const dirty = store.snapshot.dirty && !sameDraftIntent(store.snapshot.draft, remote);
      if (!dirty || store.snapshot.draft.version === undefined)
        store.serverVersion = remote.version ?? 0;
      store.snapshot = {
        ...store.snapshot,
        draft: dirty ? mergeAttachments(store.snapshot.draft, remote) : remote,
        confirmed: remote,
        loaded: true,
        dirty,
        storageError: "",
      };
      store.comparison = `${head}:${base}`;
      persistBrowser(reviewAlias(pr), store);
    } catch (cause) {
      store.snapshot = {
        ...store.snapshot,
        storageError: `Could not load or save the review draft: ${cause instanceof Error ? cause.message : String(cause)}. Your browser copy is kept.`,
      };
    }
    notify(store);
  })();
  store.loading = task;
  void task.finally(() => {
    if (store.loading === task) store.loading = undefined;
  });
  return task;
}

/** Synchronous browser persistence closes the gap between clicking Save and starting the server request. */
function persistBrowser(alias: string, store: DraftStore) {
  try {
    localStorage.setItem(
      `biff:review-current:${alias}`,
      JSON.stringify({ ...store.snapshot.draft, browserPending: store.snapshot.dirty }),
    );
    store.snapshot = { ...store.snapshot, storageError: "" };
  } catch {
    store.snapshot = {
      ...store.snapshot,
      storageError:
        "Could not save your browser copy. Keep this tab open until the server save succeeds.",
    };
  }
}

/** Every mounted view observes the same mutation before any network request completes. */
function notify(store: DraftStore) {
  store.listeners.forEach((listener) => listener());
}
