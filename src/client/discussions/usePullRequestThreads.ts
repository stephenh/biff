import { useMemo } from "react";
import type { GitHubComment } from "../../shared/discussions/githubComments";
import type { PendingComment } from "../../shared/discussions/pendingReview";
import type { PullRequest } from "../../shared/pullRequests/pullRequests";
import type { ReviewLine } from "../../shared/discussions/discussion";
import type { PullRequestRef } from "../../shared/reviews/reviews";
import { buildDiscussionThreads, buildThreads } from "./githubCommentThreads";
import { comparisonKey, useHeldThreads } from "./lineComments";
import type { useConversation } from "./useConversation";
import type { PendingReviewState } from "./usePendingReview";
import { trpc } from "../resources/trpc";

/**
 * Assemble a PR's GitHub threads and saved review comments, and re-anchor published threads.
 *
 * Biff can place a published thread on a new line, which it calls an attachment. An attachment
 * only matches when it was made against the head and base this review shows. `threads` holds the
 * inline threads and saved review comments; `discussionThreads` adds review-wide comments.
 */
export function usePullRequestThreads(
  pr: PullRequestRef,
  pullRequest: PullRequest,
  conversation: ReturnType<typeof useConversation>,
  pendingReview: PendingReviewState,
) {
  const head = pullRequest.head.sha;
  const base = pullRequest.base.sha;
  const submissions = pendingReview.submissions;

  // The pending review can drop a draft before the post returns. Keep its preview at the
  // selected line. For older drafts without IDs, use their current array index.
  const pendingComments = useMemo(() => {
    const comments = new Map<string | number, PendingComment>(
      pendingReview.content.comments.map((draft, index) => [draft.id ?? index, draft]),
    );
    for (const [id, submission] of submissions) {
      const current = comments.get(id);
      if (submission.draft && (!current || current.body === submission.draft.body))
        comments.set(id, submission.draft);
    }
    // A poll can show the published thread first. Hide only the draft with the same text,
    // so an edit made during publication stays visible.
    for (const comment of conversation.data?.inline ?? []) {
      if (comment.biffThreadId && comments.get(comment.biffThreadId)?.body === comment.body)
        comments.delete(comment.biffThreadId);
    }
    return [...comments.values()];
  }, [pendingReview.content.comments, submissions, conversation.data]);
  const savedAttachments = useMemo(
    () =>
      new Map(
        (conversation.data?.inline ?? [])
          .filter((comment) => comment.biffAttachment)
          .map((comment) => [String(comment.id), comment.biffAttachment!]),
      ),
    [conversation.data],
  );
  const placedThreads = useMemo(() => {
    const data = conversation.data;
    if (!data) return buildThreads(undefined, pendingComments);
    const inline = data.inline.map((comment) => placeComment(comment, submissions, head, base));
    return buildThreads({ ...data, inline }, pendingComments);
  }, [conversation.data, pendingComments, head, base, submissions]);
  const threads = useHeldThreads(
    placedThreads,
    comparisonKey({ commitId: head, baseCommitId: base }),
  );
  const discussionThreads = useMemo(
    () => buildDiscussionThreads(conversation.data, threads, pullRequest.user.login),
    [conversation.data, threads, pullRequest.user.login],
  );

  /** Whether Biff holds an attachment for this published thread that it can move. */
  function canReanchor(githubId: number): boolean {
    return savedAttachments.has(String(githubId));
  }

  /**
   * Move only Biff's attachment immediately; GitHub IDs, replies, and resolution remain unchanged.
   *
   * The server rejects the move if the attachment it holds is no longer the one shown here, such
   * as after a move in another tab; the failure then reloads the conversation.
   */
  function reanchorThread(githubId: number, line: ReviewLine) {
    const expected = savedAttachments.get(String(githubId));
    if (!expected) return;
    const location = { ...line, commitId: head, baseCommitId: base, matched: true };
    conversation.mutate(
      `Thread ${githubId} · ${location.path}:${location.line}`,
      (current) =>
        current && {
          ...current,
          inline: current.inline.map((comment) =>
            comment.id === githubId ? { ...comment, biffAttachment: location } : comment,
          ),
        },
      async () => {
        await trpc.pr.reanchorThread.mutate({
          pr,
          path: location.path,
          line: location.line,
          side: location.side,
          commitId: location.commitId,
          baseCommitId: location.baseCommitId,
          githubId,
          expected,
        });
        conversation.refresh();
      },
    );
  }

  return { threads, discussionThreads, pendingComments, canReanchor, reanchorThread };
}

/**
 * Prefer Biff's saved placement when it belongs to the open comparison.
 *
 * A push can move line 3 to line 13 while GitHub accepts a comment. The reader still sees
 * line 3, so use the selected line until they load the new diff. Without a selection, mark
 * a different comparison's attachment outdated or keep GitHub's placement if Biff has none.
 */
function placeComment(
  comment: GitHubComment,
  submissions: PendingReviewState["submissions"],
  head: string,
  base: string,
): GitHubComment {
  const saved = comment.biffAttachment;
  if (saved?.commitId === head && saved.baseCommitId === base) return comment;
  const selected = comment.biffThreadId
    ? submissions.get(comment.biffThreadId)?.location
    : undefined;
  if (selected?.commitId === head && selected.baseCommitId === base)
    return { ...comment, biffAttachment: { ...selected, baseCommitId: base, matched: true } };
  return saved ? { ...comment, biffAttachment: { ...saved, matched: false } } : comment;
}
