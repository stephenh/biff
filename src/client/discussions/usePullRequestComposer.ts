import { useEffect, useState } from "react";
import type { PullRequest } from "../../shared/pullRequests/pullRequests";
import type { PendingComment } from "../../shared/discussions/pendingReview";
import type { PullRequestRef } from "../../server/trpc/refs";
import { reviewAlias } from "../../shared/reviewAlias";
import { activityKeys } from "../resources/activityKeys";
import { backgroundWrite } from "../resources/backgroundWrite";
import type { CommentSelection, LineThread } from "./lineComments";
import { pendingThreadId } from "./githubCommentThreads";
import type { LocalDiscussion } from "./LocalDiscussion";
import type { PendingReviewState } from "./usePendingReview";
import type { usePullRequestThreads } from "./usePullRequestThreads";
import { useStableCallback } from "../ui/reactHooks";
import { inReview, useDiscussionDrafts, type DiscussionDraftEntry } from "./useDiscussionDraft";

/**
 * Ask AI about a PR line, post a GitHub comment, or add a comment to the pending review.
 *
 * Each line and thread keeps its own unsent text, so closing a composer and opening another does
 * not lose either. A saved review comment opens with its saved text. While a saved review comment
 * is being re-anchored, the composer at its new line starts with its text, and saving it there
 * moves the comment.
 */
export function usePullRequestComposer(options: {
  pr: PullRequestRef;
  pullRequest: PullRequest;
  pendingReview: PendingReviewState;
  threads: LineThread[];
  postComment: ReturnType<typeof usePullRequestThreads>["postComment"];
  local: LocalDiscussion;
  /** The saved review comment the reader is moving to a new line. */
  reanchorPendingCommentId?: string;
  /** Called whenever a review comment saves, which finishes moving a re-anchored one. */
  onReviewCommentSaved(): void;
}) {
  const pr = options.pr;
  const pendingReview = options.pendingReview;
  const alias = reviewAlias(pr);
  const head = options.pullRequest.head.sha;
  const base = options.pullRequest.base.sha;
  const reanchorId = options.reanchorPendingCommentId;
  const [active, setActive] = useState<CommentSelection>();
  const drafts = useDiscussionDrafts(pr, `${base}:${head}`);
  const { unsent, detached } = unsentEdits(
    drafts.bodies,
    options.threads,
    pendingReview.content.comments,
  );
  const thread = options.threads.find((entry) => entry.id === active?.threadId);
  const draft = thread?.pendingComment;
  const moving =
    reanchorId && !active?.threadId
      ? pendingReview.content.comments.find((entry) => entry.id === reanchorId)
      : undefined;
  // A comment follows its ID when the reader moves it onto a line with an unsent draft.
  const bodyKey = moving?.id ? pendingThreadId(moving.id) : active ? draftKey(active) : "";
  const bodyEntry = drafts.bodies[bodyKey];
  // The original comment can disappear while the editor is open or between visits.
  const recovered = !draft && !moving && active?.threadId ? bodyEntry?.line : undefined;
  const needsReanchoring = Boolean(draft?.needsReanchoring || recovered?.needsReanchoring);
  const body = bodyEntry?.body ?? moving?.body ?? draft?.body ?? "";
  const saving = pendingReview.isPosting(moving?.id ?? draft?.id ?? recovered?.id);

  // A reload or another tab can confirm a transfer without this tab receiving the save response.
  useEffect(() => {
    if (!pendingReview.confirmed) return;
    for (const [key, entry] of Object.entries(drafts.bodies)) {
      // Another tab saving the same draft must not clear this tab's open editor.
      if (key === bodyKey) continue;
      if (inReview(pendingReview.confirmed, key, entry)) drafts.acknowledge(key);
    }
  }, [pendingReview.confirmed, bodyKey]);

  /** Preserve the source comparison when the overview removes an outdated comment mid-edit. */
  function setBody(value: string) {
    if (!active) return;
    const source = moving ?? draft ?? recovered;
    const { path, side, line } = source ?? active.line;
    drafts.setComment(bodyKey, value, {
      id: source?.id,
      path,
      side,
      line,
      commitId: source?.commitId ?? head,
      baseCommitId: source?.baseCommitId ?? base,
      needsReanchoring: source?.needsReanchoring,
    });
  }

  /**
   * Add or update a pending comment before posting it or leaving it for the review.
   *
   * Both actions finish moving a comment. Only an immediate post asks GitHub to publish it.
   */
  function save(publish: boolean) {
    if (!active || !body.trim() || (publish && needsReanchoring)) return;
    // Leave an in-flight post alone. Otherwise replace the previous draft in place.
    const existing = moving ?? (saving ? undefined : draft);
    // Editing the words never confirms that the same line number still holds the same code.
    // Only a new comment or an explicit move uses the open comparison.
    const location = recovered?.needsReanchoring
      ? recovered
      : { ...active.line, commitId: head, baseCommitId: base };
    // A detached edit can be a retry of a post whose response was lost. Keep that receipt ID.
    // Adding it back to the review instead needs a new thread because the old one is gone.
    if (
      recovered?.id &&
      !publish &&
      !needsReanchoring &&
      !window.confirm(
        "The original draft is no longer pending. Check GitHub first to avoid posting twice. Add this as a separate review comment?",
      )
    )
      return;
    const retryId = publish ? recovered?.id : undefined;
    const id = existing?.id ?? retryId ?? bodyEntry?.postId ?? crypto.randomUUID();
    const comment = moving
      ? { ...location, body, id, reanchor: true }
      : { ...(existing ?? location), body, id };
    pendingReview.setContent((current) => ({
      ...current,
      comments: current.comments.some((entry) => entry.id === id)
        ? current.comments.map((entry) => (entry.id === id ? comment : entry))
        : [...current.comments, comment],
    }));
    options.onReviewCommentSaved();
    // Choosing Add to Review also withdraws a failed immediate post with unchanged text.
    if (!publish) pendingReview.retireFailedPost(recovered?.id ?? id);
    setActive(undefined);
    if (!publish) return comment.id;
    backgroundWrite({
      id: pendingReview.publishWriteId(comment.id),
      activityKey: activityKeys.githubComments(alias),
      label: `Comment ${comment.path}:${comment.line}`,
      send: () => options.postComment(comment),
      failed: () => {
        // A recovered edit can still be in the composer after its original thread disappeared.
        if (!drafts.isCurrent(bodyKey)) pendingReview.postFailed(comment.id);
      },
    });
    active.onSubmitted?.();
  }

  /** Remove only this pending comment; publication and the other pending comments are unchanged. */
  function deleteReviewComment() {
    if (!draft?.id) return;
    pendingReview.setContent((current) => ({
      ...current,
      comments: current.comments.filter((entry) => entry.id !== draft.id),
    }));
    drafts.acknowledge(bodyKey);
    setActive(undefined);
  }

  /** Clearing an editor does not delete the saved review comment. Only Delete does that. */
  function close() {
    if (bodyEntry && !bodyEntry.body.trim()) drafts.acknowledge(bodyKey);
    setActive(undefined);
  }

  // An Activity retry can finish after the reader reopened this line or started another draft.
  const stillEditing = useStableCallback(
    (selection: CommentSelection, entry: DiscussionDraftEntry | undefined) =>
      active === selection && bodyEntry === entry,
  );

  /** An empty composer switches to private drafting. A written question goes straight to Claude. */
  async function ask() {
    if (!active) return;
    if (!bodyEntry?.body.trim()) options.local.startQuestion(active);
    else {
      await options.local.ask(active, bodyEntry.body, bodyEntry.id, () =>
        stillEditing(active, bodyEntry),
      );
      drafts.acknowledge(bodyKey);
      if (!stillEditing(active, bodyEntry)) return;
    }
    setActive(undefined);
  }

  return {
    active,
    setActive,
    close,
    thread,
    body,
    bodyKey,
    draftError: drafts.error(bodyKey),
    detached,
    saving,
    needsReanchoring,
    unsent: unsent.size > 0 || options.local.hasUnsentQuestion,
    hasLineDraft: (line: CommentSelection["line"]) =>
      unsent.has(draftKey({ line })) || options.local.hasQuestion(line),
    setBody,
    saveComment: () => save(true),
    saveReviewComment: () => save(false),
    deleteReviewComment,
    ask,
  };
}

/** A new comment and edits to existing drafts can share a line without sharing text. */
function draftKey(selection: CommentSelection): string {
  const { path, side, line } = selection.line;
  return selection.threadId ?? `${path}:${side}:${line}`;
}

/**
 * Protect unsent text during updates and recover edits after a pending comment disappears.
 *
 * The comment shortcut opens line drafts. Edits to a pending comment have their own key,
 * so submitting or deleting that comment can remove the only way to reopen the edit.
 */
function unsentEdits(
  bodies: Record<string, DiscussionDraftEntry>,
  threads: LineThread[],
  comments: PendingComment[],
) {
  const detached = new Map<string, CommentSelection>();
  const unsent = new Set<string>();
  for (const [key, entry] of Object.entries(bodies)) {
    // An optimistic preview already represents the draft until the server accepts or drops it.
    if (!entry.body.trim() || inReview(comments, key, entry)) continue;
    // The first deployment stored line keys without a location. Paths can contain colons.
    const lineDraft = entry.line
      ? key === draftKey({ line: entry.line })
      : /:(LEFT|RIGHT):\d+$/.test(key);
    if (!lineDraft && !threads.some((item) => item.id === key)) {
      // The first deployment saved no location. An unreachable edit must not block a PR update.
      if (!entry.line) continue;
      detached.set(key, { line: entry.line, threadId: key });
    }
    unsent.add(key);
  }
  return { unsent, detached };
}
