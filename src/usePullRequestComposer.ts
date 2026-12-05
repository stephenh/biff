import { useRef, useState } from "react";
import type { PullRequest } from "../shared/types";
import type { PullRequestRef } from "../server/trpc/refs";
import { reviewAlias } from "../shared/reviewAlias";
import { backgroundWrite } from "./backgroundWrite";
import { commentPublications } from "./commentPublications";
import type { CommentSelection, LineThread } from "./lineComments";
import type { LocalDiscussion } from "./LocalDiscussion";
import type { ReviewDraftState } from "./reviewDraft";
import type { useConversation } from "./useConversation";
import { trpc } from "./trpc";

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
  draftState: ReviewDraftState;
  conversation: ReturnType<typeof useConversation>;
  threads: LineThread[];
  local: LocalDiscussion;
  /** The saved review comment the reader is moving to a new line. */
  reanchorDraftId?: string;
  /** Called whenever a review comment saves, which finishes moving a re-anchored one. */
  onReviewCommentSaved(): void;
}) {
  const pr = options.pr;
  const draftState = options.draftState;
  const alias = reviewAlias(pr);
  const head = options.pullRequest.head.sha;
  const base = options.pullRequest.base.sha;
  const reanchorId = options.reanchorDraftId;
  const [active, setActive] = useState<CommentSelection>();
  const [bodies, setBodies] = useState<Record<string, ComposerBody>>({});
  const submissions = useRef(new Map<string, CommentSubmission>());
  const stale = draftState.draft.commitId !== head;
  const unsent = Object.values(bodies).some((entry) => entry.body.trim());
  const thread = options.threads.find((entry) => entry.id === active?.threadId);
  const bodyKey = active
    ? `${active.line.path}:${active.line.side}:${active.line.line}:${active.threadId ?? "new"}`
    : "";
  const bodyEntry = bodies[bodyKey];
  const body = bodyEntry?.body ?? (thread?.draftIndex !== undefined ? thread.comments[0].body : "");

  /** Open a line's composer; at the new line of a re-anchored review comment, start from its text. */
  function open(selection: CommentSelection) {
    if (reanchorId && !selection.threadId) {
      const comment = draftState.draft.comments.find((entry) => entry.id === reanchorId);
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

  /** A review comment remains private in the shared browser draft until submission. */
  function saveReviewComment() {
    if (!active || stale || !body.trim()) return;
    const existing = reanchorId
      ? draftState.draft.comments.find((entry) => entry.id === reanchorId)
      : thread?.draftIndex === undefined
        ? undefined
        : draftState.draft.comments[thread.draftIndex];
    const comment = {
      ...existing,
      ...active.line,
      body,
      commitId: head,
      baseCommitId: base,
      needsReanchoring: false,
      ...(reanchorId ? { reanchor: true, anchor: undefined } : {}),
    };
    draftState.setDraft((current) => ({
      ...current,
      comments: existing
        ? current.comments.map((entry) => (entry.id === existing.id ? comment : entry))
        : [...current.comments, comment],
    }));
    options.onReviewCommentSaved();
    clearComposer();
    setActive(undefined);
  }

  /** Remove only this saved draft; publication and other staged comments are unchanged. */
  function deleteReviewComment() {
    if (thread?.draftIndex === undefined) return;
    const comment = draftState.draft.comments[thread.draftIndex];
    if (!comment?.id) return;
    draftState.setDraft((current) => ({
      ...current,
      comments: current.comments.filter((entry) => entry.id !== comment.id),
    }));
    clearComposer();
    setActive(undefined);
  }

  /**
   * Return to the review immediately and publish an immutable submission in the background.
   *
   * Keep the draft until GitHub acknowledges it. Identity checks prevent an older submission
   * from clearing text typed into a reopened composer while its request was still pending.
   */
  function saveComment() {
    if (!active || !body.trim()) return;
    const key = bodyKey;
    const entry = bodyEntry;
    const text = body;
    const line = { ...active.line };
    const savedComment =
      thread?.draftIndex === undefined ? undefined : draftState.draft.comments[thread.draftIndex];
    let submission = submissions.current.get(key);
    if (!submission || submission.entry !== entry || submission.body !== text) {
      submission = { entry, body: text, id: crypto.randomUUID() };
      submissions.current.set(key, submission);
    }
    const requestId = submission.id;
    const reviewComment = {
      ...savedComment,
      ...line,
      body: text,
      id: savedComment?.id ?? requestId,
      commitId: head,
      baseCommitId: base,
    };
    draftState.setDraft((current) => ({
      ...current,
      comments: current.comments.some((entry) => entry.id === reviewComment.id)
        ? current.comments.map((entry) => (entry.id === reviewComment.id ? reviewComment : entry))
        : [...current.comments, reviewComment],
    }));
    const viewer = options.conversation.data?.viewer ?? "You";
    backgroundWrite({
      id: `github-comments:${alias}:${requestId}`,
      scope: `github-comments:${alias}`,
      label: `Comment ${line.path}:${line.line}`,
      send: async () => {
        commentPublications.add(
          alias,
          requestId,
          "inline",
          { ...line, body: text, user: { login: viewer }, html_url: "", commit_id: head },
          reviewComment.id,
        );
        await draftState.flush();
        const result = await trpc.pr.postInlineComment.mutate({
          pr,
          commitId: head,
          comment: reviewComment,
          submissionId: requestId,
        });
        commentPublications.acknowledge(alias, requestId, result);
        draftState.acknowledge(
          { commitId: head, body: "", comments: [reviewComment] },
          result.biffDraft,
        );
        setBodies((current) => {
          if (current[key] !== entry) return current;
          const next = { ...current };
          delete next[key];
          return next;
        });
        options.conversation.refresh();
      },
      failed: () => commentPublications.fail(alias, requestId),
    });
    setActive(undefined);
    active.onSubmitted?.();
  }

  /** Save a PR-side note to the same durable local discussion without a GitHub write. */
  async function saveLocalComment() {
    if (!active || !body.trim()) return;
    await options.local.create(active, body);
    clearComposer();
    setActive(undefined);
  }

  /** Remove saved text so reopening a review draft reads its latest saved body. */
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
    unsent,
    open,
    setBody,
    saveComment,
    saveReviewComment,
    deleteReviewComment,
    saveLocalComment,
  };
}
