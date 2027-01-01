import type { Conversation, GitHubComment } from "../../shared/discussions/githubComments";
import type { PendingComment } from "../../shared/discussions/pendingReview";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import type { PullRequestRef } from "../../shared/reviews/reviews";
import type { Services } from "../daemon/services";
import type { Storage } from "../database/storage";
import { editOrDeleteInDiscussion } from "../discussions/discussionActions";
import { markRead, notifyDiscussion, updateDiscussion } from "../discussions/discussionThreads";
import type { CommentKind } from "../github/githubClient";
import { updateGitHubCommentResolved } from "../stores/reviewMessageStore";
import { refreshConversation, saveCommentReceipt } from "./conversationImport";

/**
 * Save the reader's personal resolution for a live GitHub issue comment on this PR.
 * Return false for missing or deleted comments, inline comments and reviews.
 */
export function resolveComment(
  storage: Storage,
  input: { pr: PullRequestRef; id: number; resolved: boolean },
): boolean {
  return updateGitHubCommentResolved(storage.db, reviewAlias(input.pr), input.id, input.resolved);
}

/**
 * Resolve or reopen a GitHub thread and return the updated conversation, or undefined if the thread is missing.
 * Resolving marks only the displayed messages (`keys`) read. A reply the reader hasn't loaded stays unread.
 */
export function resolveThread(
  services: Services,
  input: { pr: PullRequestRef; id: string; resolved: boolean; keys: string[] },
): Promise<Conversation | undefined> {
  const { storage, github } = services;
  const { repo, number } = input.pr;
  const alias = reviewAlias(input.pr);

  // Resolve and reopen one GitHub thread one request at a time, in the order the server received them. Each reads the
  // conversation, may call GitHub, then updates the local discussion; two tabs toggling one thread must not interleave.
  const queue = `github-thread:${alias}:${input.id}`;
  return storage.serialize(queue, async () => {
    const conversation = await refreshConversation(
      storage,
      github,
      services.threadSync,
      repo,
      number,
    );
    const root = conversation.inline.find(
      (comment) => !comment.in_reply_to_id && comment.reviewThread?.id === input.id,
    );
    if (!root?.reviewThread) return undefined;
    const comments = conversation.inline.filter(
      (comment) => comment.id === root.id || comment.in_reply_to_id === root.id,
    );

    const resolution = await services.publication.resolveThread(
      repo,
      number,
      input.id,
      input.resolved,
    );

    // Keep Biff's saved copy of the thread, and its read receipts, in step with GitHub.
    const discussion = await updateDiscussion(storage, alias, (discussion) => {
      for (const thread of discussion.threads)
        if (thread.messages.some((message) => message.published?.id === root.id))
          thread.resolved = resolution.resolved;
      if (resolution.resolved) markRead(discussion, input.keys);
    });
    for (const comment of comments) comment.reviewThread = resolution;
    return { ...conversation, commentReads: discussion.commentReads };
  });
}

/**
 * Publish one line comment immediately, outside a review.
 *
 * A comment with a pending-comment ID is saved in the pending review before publication, and
 * follows its hunk to the PR's current head, so a failed publication never loses it. A retried
 * submission ID recovers an earlier success.
 */
export async function postInlineComment(
  services: Services,
  input: { pr: PullRequestRef; commitId: string; comment: PendingComment; submissionId?: string },
): Promise<GitHubComment> {
  const { repo, number } = input.pr;
  const posted = await services.publication.inlineComment(
    repo,
    number,
    input.commitId,
    input.comment,
    input.submissionId,
    input.comment.id
      ? () => services.threadSync.prepareInlineComment(repo, number, input.commitId, input.comment)
      : undefined,
  );

  // Link the receipt to the pending message even when a legacy marker names another ID.
  const storage = services.storage;
  await storage.serialize("review", async () =>
    storage.db.transaction(() =>
      saveCommentReceipt(
        storage.db,
        reviewAlias(input.pr),
        posted,
        "inline_comment",
        input.comment,
      ),
    )(),
  );
  notifyDiscussion(storage);
  await services.threadSync.refresh(repo, number);
  return posted;
}

/** Edit a published comment or delete it when `body` is undefined. */
export async function editOrDeleteComment(
  services: Services,
  pr: PullRequestRef,
  id: number,
  kind: CommentKind,
  body: string | undefined,
): Promise<void> {
  // Wait for GitHub before taking the review queue so a slow request can't block other edits.
  await services.publication.editOrDeleteComment(pr.repo, pr.number, id, kind, body);
  if (kind === "inline")
    await updateDiscussion(services.storage, reviewAlias(pr), (discussion) => {
      // editOrDeleteInDiscussion can remove a thread, so iterate over a copy.
      for (const thread of discussion.threads.slice()) {
        const message = thread.messages.find((entry) => entry.published?.id === id);
        if (message) editOrDeleteInDiscussion(discussion, thread, message.id, body);
      }
    });
}
