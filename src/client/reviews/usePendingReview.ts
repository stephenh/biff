import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { ReviewLine } from "../../shared/reviews/reviewThreads";
import type {
  PendingComment,
  PendingReview,
  ReviewSubmission,
} from "../../shared/reviews/pendingReviews";
import type { PullRequestRef } from "../../shared/reviews/reviews";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import { trpc } from "../resources/trpc";
import { activityKeys } from "../resources/activityKeys";
import { activities, useActivity, useActivityEntries } from "../resources/activity";
import { backgroundWrite } from "../resources/backgroundWrite";
import { onReviewEvent, subscribeDiscussion } from "../resources/resourceEvents";
import { errorMessage } from "../../shared/errors";
import { isJsonObject, readJson, writeJson } from "../resources/browserStorage";
import { retireReviewDrafts, type DiscussionDraftEntry } from "./useDiscussionDraft";
import type { useConversation } from "./useConversation";

export type PendingReviewState = ReturnType<typeof usePendingReview>;

/** A reader can edit a saved comment, move it, or recover text after the comment disappears. */
interface CommentEdit {
  line: ReviewLine;
  body: string;
  existing?: PendingComment;
  recovered?: DiscussionDraftEntry["line"];
  reanchor?: boolean;
  draft?: { postId?: string; isCurrent(): boolean };
}

/** Keep the selected line in the open diff even if GitHub posts the comment on a newer head. */
interface Submission {
  location: ReviewLine & { commitId: string; baseCommitId?: string };
  draft?: PendingComment;
}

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
  /** The latest local edit version, including any unsaved edit restored after reload. */
  sent: number;
  timer?: ReturnType<typeof setTimeout>;
  loading?: Promise<void>;
  /** Something changed while `loading` was in flight, so its answer may already be old. */
  reload?: boolean;
}
const stores = new Map<string, PendingReviewStore>();
const saveDelayMs = 300;

/** The diff and inbox overview own Activity. Nested AI draft editors show their own inline retry. */
export function usePendingReviewWithActivity(
  pr: PullRequestRef,
  commitId: string,
  baseCommitId: string,
): PendingReviewState {
  const pending = usePendingReview(pr, commitId, baseCommitId);
  useActivity({
    activityKey: activityKeys.pendingReviewLoad(reviewAlias(pr)),
    label: "Load pending review",
    loading: !pending.loaded,
    error: pending.storageError,
    retry: pending.retryLoad,
  });
  return pending;
}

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
  const entries = useActivityEntries();
  const [submissions, setSubmissions] = useState(() => new Map<string, Submission>());
  const content = useMemo(
    () => ({
      ...snapshot.content,
      // If the reader submits before autosave finishes, use the version `flush` will save.
      // Sending the last confirmed version instead would leave the published summary pending.
      version: store.pending || snapshot.content.version,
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
    // A failed initial read must recover without discarding the browser copy.
    const stopRetries = onReviewEvent("reconciliation-retry", (retried) => {
      if (retried === alias && !store.snapshot.loaded) void load(true);
    });
    return () => {
      unsubscribe();
      window.removeEventListener("focus", refreshSaved);
      stopRetries();
    };
  }, [alias, commitId, baseCommitId]);

  /**
   * Show the server's pending review, unless this tab has edits it has not saved yet.
   *
   * A forced load reads again even when the pending review is already loaded. If a load is in
   * flight, the forced one runs after it.
   */
  function load(force = false): Promise<void> {
    if (store.loading) {
      // I.e. a push lands after the server read the PR for the load in flight. Without a second
      // load, this tab would never hear about it.
      if (force) store.reload = true;
      return store.loading;
    }
    if (store.snapshot.loaded && !force) return Promise.resolve();
    const task = trpc.pr.pendingReview.query({ pr }).then(
      (remote) => {
        update({
          ...(store.pending ? {} : { content: remote }),
          loaded: true,
          storageError: "",
        });
      },
      (cause: unknown) => {
        update({
          storageError: `Could not load the pending review: ${errorMessage(cause)}. Your browser copy is kept.`,
        });
      },
    );
    store.loading = task.finally(() => {
      store.loading = undefined;
      if (!store.reload) return;
      store.reload = false;
      if (!store.pending) return load(true);
    });
    return store.loading;
  }

  /** Show the change now and save it shortly; a failed save keeps the text and offers Retry. */
  function setContent(change: { body: string } | { comments: PendingComment[] }) {
    const next = { ...store.snapshot.content, commitId, ...change };
    next.comments = next.comments.map((comment) => ({
      ...comment,
      id: comment.id ?? crypto.randomUUID(),
      commitId: comment.commitId ?? commitId,
      baseCommitId:
        comment.baseCommitId ??
        (comment.commitId && comment.commitId !== commitId ? undefined : baseCommitId),
    }));
    store.pending = nextVersion();
    update({ content: next }, true);
    clearTimeout(store.timer);
    store.timer = setTimeout(save, saveDelayMs);
  }

  /** Keep a comment for the review, withdrawing Retry even when the wording hasn't changed. */
  function addComment(edit: CommentEdit): string {
    const comment = saveComment(edit, "review");
    retireFailedPost(edit.recovered?.id ?? comment.id);
    return comment.id;
  }

  /** Save the comment first so the reader keeps a draft if GitHub rejects the post. */
  function postComment(
    edit: CommentEdit,
    conversation: ReturnType<typeof useConversation>,
  ): string {
    const comment = saveComment(edit, "github");
    const { id, path, side, line } = comment;
    const location = { path, side, line, commitId, baseCommitId };
    const writeId = publishWriteId(id);
    backgroundWrite({
      id: writeId,
      activityKey: activityKeys.githubComments(alias),
      label: `Comment ${path}:${line}`,
      send,
      failed: () => {
        // Another tab may remove the pending comment. Keep Retry while this tab still has its edit.
        if (!edit.draft?.isCurrent() && commentIndex(comment) === -1) activities.remove(writeId);
      },
    });
    return id;

    /** Keep the preview on the selected line even if a refresh removes the pending comment. */
    async function send() {
      setSubmissions((current) => new Map(current).set(id, { location, draft: comment }));
      let result;
      try {
        await flush();
        result = await trpc.pr.postInlineComment.mutate({
          pr,
          commitId,
          comment,
          submissionId: id,
        });
      } finally {
        // A late response must leave a newer preview alone, even after Activity replaced this post.
        const posted = Boolean(result);
        setSubmissions((current) => {
          if (current.get(id)?.draft !== comment) return current;
          const next = new Map(current);
          if (posted) next.set(id, { location });
          else next.delete(id);
          return next;
        });
      }
      // GitHub includes the hidden receipt marker in the body.
      conversation.addComment("inline", { ...result, body: comment.body, biffThreadId: id });
      acknowledge({ body: "", comments: [comment] });
      conversation.refresh();
    }
  }

  /** Save the edit in the pending review and return the comment to post or keep for later. */
  function saveComment(edit: CommentEdit, destination: "review" | "github") {
    // A correction needs its own thread while GitHub might still accept the original.
    const existing = isPosting(edit.existing?.id) ? undefined : edit.existing;
    const recovered = edit.recovered;
    // GitHub may have accepted the post before Biff lost the response. Retry with the same ID.
    // Adding recovered text to the review creates a separate comment.
    const retryId = destination === "github" ? recovered?.id : undefined;
    const id = existing?.id ?? retryId ?? edit.draft?.postId ?? crypto.randomUUID();

    // A push can replace the code at the same line number. Keep an outdated location until the reader moves it.
    const location = recovered?.needsReanchoring
      ? recovered
      : { ...edit.line, commitId, baseCommitId };
    const comment = edit.reanchor
      ? { ...location, body: edit.body, id, reanchor: true }
      : { ...(existing ?? location), body: edit.body, id };
    const comments = [...store.snapshot.content.comments];
    const index = commentIndex(existing ?? comment);
    if (index === -1) comments.push(comment);
    else comments[index] = comment;
    setContent({ comments });
    return comment;
  }

  /** Only older comments without IDs still rely on their position in the displayed review. */
  function commentIndex(comment: PendingComment) {
    return comment.id
      ? store.snapshot.content.comments.findIndex((entry) => entry.id === comment.id)
      : content.comments.findIndex((entry) => entry === comment);
  }

  /** Editing a comment in the overview leaves its saved location intact. */
  function editComment(comment: PendingComment, body: string) {
    const comments = [...store.snapshot.content.comments];
    const index = commentIndex(comment);
    if (index === -1) return;
    comments[index] = { ...comments[index], body };
    setContent({ comments });
  }

  /** Remove only the selected comment, even if another comment has the same text. */
  function deleteComment(comment: PendingComment) {
    const index = commentIndex(comment);
    if (index === -1) return;
    setContent({ comments: store.snapshot.content.comments.filter((_, i) => i !== index) });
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
    retireReviewDrafts(alias, result.comments);
    update({ content: result, storageError: "" });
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

  /** Lock editing during review submission. A failure keeps the review for Retry. */
  async function publish(sent: ReviewSubmission, submissionId: string): Promise<void> {
    update({ publishing: true });
    try {
      await flush();
      await trpc.pr.submitReview.mutate({ pr, ...sent, submissionId });
      acknowledge(sent);
    } finally {
      update({ publishing: false });
    }
  }

  /** Clear the published summary and comments while keeping newer edits, even with identical summary text. */
  function acknowledge(sent: Pick<PendingReview, "body" | "comments" | "version">) {
    const current = store.snapshot.content;
    retireReviewDrafts(alias, sent.comments);
    // update retires Retry only for removed comments. A newer version can have its own failure.
    update({
      content: {
        ...current,
        // An unsaved edit still carries the last confirmed version.
        body:
          !store.pending && current.version === sent.version && current.body === sent.body
            ? ""
            : current.body,
        comments: current.comments.filter(
          (comment) =>
            !sent.comments.some((entry) => entry.id === comment.id && entry.body === comment.body),
        ),
      },
    });
  }

  /** Publishing or choosing Add to Review withdraws Retry for a failed immediate post. */
  function retireFailedPost(commentId: string) {
    const id = publishWriteId(commentId);
    if (activities.getSnapshot().some((entry) => entry.id === id && entry.status === "error"))
      activities.remove(id);
  }

  /** Both the overview and the inline composer must exclude a post still waiting on GitHub. */
  function isPosting(commentId: string | undefined): boolean {
    return Boolean(
      commentId &&
      entries.some((entry) => entry.id === publishWriteId(commentId) && entry.status === "saving"),
    );
  }

  /** Update the pending review and remove Retry for comments the reader changed or deleted. */
  function update(change: Partial<Snapshot>, localEdit = false) {
    if (change.content) {
      for (const previous of store.snapshot.content.comments) {
        if (!previous.id) continue;
        const replacement = change.content.comments.find((comment) => comment.id === previous.id);
        if (replacement?.body === previous.body) continue;
        if (localEdit) retireReviewDrafts(alias, [previous]);
        // Local corrections need a new thread if GitHub accepts the original before we save.
        if (localEdit && replacement && isPosting(previous.id))
          replacement.id = crypto.randomUUID();
        // A refresh can drop the draft before GitHub answers. In that case, keep the saving
        // indicator so a correction to the preview gets a separate ID.
        if (localEdit || replacement) activities.remove(publishWriteId(previous.id));
        else retireFailedPost(previous.id);
      }
    }
    store.snapshot = { ...store.snapshot, ...change };
    persistBrowser(alias, store);
    store.listeners.forEach((listener) => listener());
  }

  /** Advance past both local and confirmed edits, even if the clock moved backward before reload. */
  function nextVersion(): number {
    const confirmed = store.snapshot.content.version ?? 0;
    store.sent = Math.max(Date.now(), store.sent + 1, confirmed + 1);
    return store.sent;
  }

  /** Identify the immediate post for this pending comment in Activity. */
  function publishWriteId(commentId: string): string {
    return `${activityKeys.githubComments(alias)}:${commentId}`;
  }

  return {
    content,
    confirmed: snapshot.loaded && !store.pending ? snapshot.content.comments : undefined,
    setSummary: (body: string) => setContent({ body }),
    addComment,
    postComment,
    submissions,
    editComment,
    deleteComment,
    included: content.comments.filter(
      (comment) => !comment.needsReanchoring && !isPosting(comment.id),
    ),
    storageError: snapshot.storageError,
    loaded: snapshot.loaded,
    publishing: snapshot.publishing,
    activityKey,
    retryLoad,
    publish,
    isPosting,
  };
}

/** Start from this browser's unsaved copy, if a save never reached the server. */
function getStore(alias: string, commitId: string): PendingReviewStore {
  let store = stores.get(alias);
  if (store) return store;
  const saved = readBrowserCopy(alias);
  const pending = saved?.pending ?? 0;
  store = {
    snapshot: {
      content: saved?.content ?? { commitId, body: "", comments: [] },
      loaded: false,
      storageError: "",
      publishing: false,
    },
    listeners: new Set(),
    pending,
    sent: pending,
  };
  stores.set(alias, store);
  return store;
}

/** Keep unsaved text in the browser until the server confirms it, so closing the tab cannot lose it. */
function persistBrowser(alias: string, store: PendingReviewStore) {
  const saved = writeJson(
    `biff:review-current:${alias}`,
    store.pending ? { ...store.snapshot.content, pendingVersion: store.pending } : undefined,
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
function readBrowserCopy(alias: string) {
  const saved = readJson(`biff:review-current:${alias}`, isUnsavedCopy);
  if (!saved) return;
  // Keep the original edit version so a retry after reload clears the submitted summary.
  // Older clients only stored the last confirmed version, so give their unsaved edit a fresh version.
  const { pendingVersion, ...content } = saved;
  return { content, pending: pendingVersion ?? Date.now() };
}

/** Whether the browser copy contains an unsaved pending review. */
function isUnsavedCopy(value: unknown): value is PendingReview & { pendingVersion?: number } {
  return (
    isJsonObject(value) &&
    value.browserPending !== false &&
    (value.pendingVersion === undefined ||
      (typeof value.pendingVersion === "number" &&
        Number.isSafeInteger(value.pendingVersion) &&
        value.pendingVersion > 0)) &&
    typeof value.body === "string" &&
    Array.isArray(value.comments)
  );
}
