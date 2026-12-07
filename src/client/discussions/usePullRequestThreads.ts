import { useMemo } from "react";
import type { PendingComment } from "../../shared/discussions/pendingReview";
import type { PullRequest } from "../../shared/pullRequests/pullRequests";
import type { ReviewLine } from "../../shared/discussions/discussion";
import type { PullRequestRef } from "../../server/trpc/refs";
import { buildDiscussionThreads, buildThreads } from "./githubCommentThreads";
import type { useConversation } from "./useConversation";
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
  pendingComments: PendingComment[],
) {
  const head = pullRequest.head.sha;
  const base = pullRequest.base.sha;
  const savedAttachments = useMemo(
    () =>
      new Map(
        (conversation.data?.inline ?? [])
          .filter((comment) => comment.biffAttachment)
          .map((comment) => [String(comment.id), comment.biffAttachment!]),
      ),
    [conversation.data],
  );
  const threads = useMemo(() => {
    const current = conversation.data
      ? {
          ...conversation.data,
          inline: conversation.data.inline.map((comment) => {
            const attachment = comment.biffAttachment;
            return attachment
              ? {
                  ...comment,
                  biffAttachment: {
                    ...attachment,
                    matched:
                      attachment.matched &&
                      attachment.commitId === head &&
                      attachment.baseCommitId === base,
                  },
                }
              : comment;
          }),
        }
      : undefined;
    return buildThreads(current, pendingComments);
  }, [conversation.data, pendingComments, head, base]);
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

  return { threads, discussionThreads, canReanchor, reanchorThread };
}
