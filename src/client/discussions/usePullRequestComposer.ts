import { useRef, useState } from "react";
import type { PullRequest } from "../../shared/pullRequests/pullRequests";
import type { PullRequestRef } from "../../server/trpc/refs";
import { reviewAlias } from "../../shared/reviewAlias";
import { activityKeys } from "../resources/activityKeys";
import { backgroundWrite } from "../resources/backgroundWrite";
import { useActivityEntries } from "../resources/activity";
import type { CommentSelection } from "./lineComments";
import type { LocalDiscussion } from "./LocalDiscussion";
import type { PendingReviewState } from "./usePendingReview";
import type { usePullRequestThreads } from "./usePullRequestThreads";
import { useStableCallback } from "../ui/reactHooks";

interface ComposerBody {
  body: string;
}
interface CommentSubmission {
  entry?: ComposerBody;
  body: string;
  id: string;
}

/**
 * Compose a PR line comment: publish it now, save it as a review comment, or keep it local.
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
  threads: ReturnType<typeof usePullRequestThreads>;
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
  const [bodies, setBodies] = useState<Record<string, ComposerBody>>({});
  const submissions = useRef(new Map<string, CommentSubmission>());
  const stale = pendingReview.content.commitId !== head;
  const unsent = Object.values(bodies).some((entry) => entry.body.trim());
  const { discussionThreads, postComment } = options.threads;
  const thread = discussionThreads.find((entry) => entry.id === active?.threadId);
  const draft = thread?.pendingComment;
  const bodyKey = active
    ? `${active.line.path}:${active.line.side}:${active.line.line}:${active.threadId ?? "new"}`
    : "";
  const bodyEntry = bodies[bodyKey];
  const body = bodyEntry?.body ?? draft?.body ?? "";
  // A comment waiting on GitHub shows as a saved review comment. Its write is named after the
  // comment's ID, so reopening it while GitHub answers keeps Save as Comment disabled.
  const saving = useActivityEntries().some(
    (entry) =>
      draft?.id !== undefined && entry.id === publishWriteId(draft.id) && entry.status === "saving",
  );

  /** Open a line's composer; at the new line of a re-anchored review comment, start from its text. */
  function open(selection: CommentSelection) {
    if (reanchorId && !selection.threadId) {
      const comment = pendingReview.content.comments.find((entry) => entry.id === reanchorId);
      if (comment)
        setBodies((current) => ({
          ...current,
          [`${selection.line.path}:${selection.line.side}:${selection.line.line}:new`]: {
            body: comment.body,
          },
        }));
    }
    setActive(selection);
  }

  /** Keep the open composer's text while the reader types. */
  function setBody(value: string) {
    setBodies((current) => ({ ...current, [bodyKey]: { body: value } }));
  }

  /** A review comment stays private in the pending review until submission. */
  function saveReviewComment() {
    if (!active || stale || !body.trim()) return;
    // A draft being posted may already have a GitHub ID. Save new text as a separate draft
    // so the original post's acknowledgement cannot discard the edit.
    const existing = reanchorId
      ? pendingReview.content.comments.find((entry) => entry.id === reanchorId)
      : saving
        ? undefined
        : draft;
    const comment = {
      ...existing,
      ...active.line,
      body,
      commitId: head,
      baseCommitId: base,
      needsReanchoring: false,
      ...(reanchorId ? { reanchor: true, anchor: undefined } : {}),
    };
    pendingReview.setContent((current) => ({
      ...current,
      comments: existing
        ? current.comments.map((entry) => (entry.id === existing.id ? comment : entry))
        : [...current.comments, comment],
    }));
    options.onReviewCommentSaved();
    clearComposer();
    setActive(undefined);
  }

  /** Remove only this pending comment; publication and the other pending comments are unchanged. */
  function deleteReviewComment() {
    if (!draft?.id) return;
    pendingReview.setContent((current) => ({
      ...current,
      comments: current.comments.filter((entry) => entry.id !== draft.id),
    }));
    clearComposer();
    setActive(undefined);
  }

  /**
   * Close the composer at once and publish the comment in the background.
   *
   * The comment joins the pending review first, so a failed post or a closed tab cannot lose it,
   * and the composer keeps its text until GitHub accepts it. Identity checks keep a finished
   * submission from clearing text typed for it meanwhile.
   */
  function saveComment() {
    if (!active || !body.trim()) return;
    const key = bodyKey;
    const entry = bodyEntry;
    const text = body;
    const line = { ...active.line };
    const submissionId = submissionFor(key, entry, text);
    const reviewComment = {
      ...draft,
      ...line,
      body: text,
      id: draft?.id ?? submissionId,
      commitId: head,
      baseCommitId: base,
    };
    pendingReview.setContent((current) => ({
      ...current,
      comments: current.comments.some((entry) => entry.id === reviewComment.id)
        ? current.comments.map((entry) => (entry.id === reviewComment.id ? reviewComment : entry))
        : [...current.comments, reviewComment],
    }));
    const selection = active;
    backgroundWrite({
      id: publishWriteId(reviewComment.id),
      activityKey: activityKeys.githubComments(alias),
      label: `Comment ${line.path}:${line.line}`,
      send: async () => {
        await postComment(reviewComment, submissionId);
        setBodies((current) => {
          if (current[key] !== entry) return current;
          const next = { ...current };
          delete next[key];
          return next;
        });
      },
    });
    setActive(undefined);
    selection.onSubmitted?.();
  }

  /** Save a PR-side note to the same durable local discussion without a GitHub write. */
  async function saveLocalComment() {
    if (!active || !body.trim()) return;
    await options.local.create(active, body, submissionFor(`local:${bodyKey}`, bodyEntry, body));
    clearComposer();
    setActive(undefined);
  }

  // An Activity retry can finish after the reader reopened this line or started another draft.
  const stillEditing = useStableCallback(
    (selection: CommentSelection, entry: ComposerBody | undefined) =>
      active === selection && bodyEntry === entry,
  );

  /** An empty composer switches to private drafting. A written question goes straight to Claude. */
  async function ask() {
    if (!active) return;
    if (!body.trim()) options.local.startQuestion(active);
    else {
      await options.local.ask(active, body, submissionFor(`ask:${bodyKey}`, bodyEntry, body), () =>
        stillEditing(active, bodyEntry),
      );
      if (!stillEditing(active, bodyEntry)) return;
      clearComposer();
    }
    setActive(undefined);
  }

  /** The Activity entry of a comment's publication, named after its pending-review ID. */
  function publishWriteId(commentId: string): string {
    return `${activityKeys.githubComments(alias)}:${commentId}`;
  }

  /** Keep one submission ID per composed text, so Retry or a second click cannot post it twice. */
  function submissionFor(key: string, entry: ComposerBody | undefined, text: string): string {
    let submission = submissions.current.get(key);
    if (!submission || submission.entry !== entry || submission.body !== text) {
      submission = { entry, body: text, id: crypto.randomUUID() };
      submissions.current.set(key, submission);
    }
    return submission.id;
  }

  /** Remove saved text so reopening a pending review reads its latest saved body. */
  function clearComposer() {
    setBodies((current) => {
      const next = { ...current };
      delete next[bodyKey];
      return next;
    });
  }

  return {
    active,
    setActive,
    thread,
    body,
    bodyKey,
    stale,
    saving,
    unsent,
    open,
    setBody,
    saveComment,
    saveReviewComment,
    deleteReviewComment,
    saveLocalComment,
    ask,
  };
}
