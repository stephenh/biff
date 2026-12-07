import { type } from "arktype";
import { TRPCError } from "@trpc/server";
import type {
  CommentAttachment,
  Conversation,
  GitHubComment,
} from "../../shared/discussions/githubComments";
import type { PendingComment, ReviewSubmission } from "../../shared/discussions/pendingReview";
import { editOrDeleteInDiscussion } from "./discussionActions";
import { markRead, notifyDiscussion, updateDiscussion } from "./discussionThreads";
import { refreshConversation, saveCommentReceipt } from "../pullRequests/conversationImport";
import { updateGitHubCommentResolved } from "./threadStore";
import { procedure } from "../trpc/init";
import { PullRequestRef } from "../trpc/refs";
import { reviewAlias } from "../../shared/reviewAlias";
import {
  CommentText,
  CommitSha,
  PendingCommentInput,
  ReadKeys,
  SubmissionId,
} from "../trpc/schemas";

/** Procedures that write PR comments and threads to GitHub. */
export const prCommentRouter = {
  /**
   * Resolve or reopen a general PR comment; this is Biff's personal state and never changes GitHub.
   *
   * The browser resolves only comments it read from the saved conversation, so the comment is in SQLite.
   */
  resolveComment: procedure
    .input(type({ pr: PullRequestRef, id: "number.integer > 0", resolved: "boolean" }))
    .mutation((options): { resolved: boolean } => {
      const input = options.input;
      const db = options.ctx.services.storage.db;
      if (!updateGitHubCommentResolved(db, reviewAlias(input.pr), input.id, input.resolved))
        throw new TRPCError({ code: "NOT_FOUND", message: "Comment not found in this PR" });
      return { resolved: input.resolved };
    }),

  /**
   * Resolve or reopen a GitHub review thread, or "complete" it after reading.
   *
   * Completing resolves only a thread the reader started and may resolve, then marks its displayed
   * messages, `keys`, read. A reply the reader hadn't loaded stays unread. Answers with the
   * conversation and the thread's new state, which the browser shows in place of its optimistic
   * change.
   */
  resolveThread: procedure
    .input(
      type({
        pr: PullRequestRef,
        id: CommentText,
        "resolved?": "boolean",
        "complete?": "boolean",
        keys: ReadKeys,
      }),
    )
    .mutation(async (options): Promise<Conversation> => {
      const input = options.input;
      const services = options.ctx.services;
      const github = services.github;
      const repo = input.pr.repo;
      const number = input.pr.number;
      const alias = reviewAlias(input.pr);
      if (!input.complete && input.resolved === undefined)
        throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid resolved state" });

      // Resolve and reopen one GitHub thread one request at a time, in the order the server received them. Each reads the
      // conversation, may call GitHub, then updates the local discussion; two tabs toggling one thread must not interleave.
      const queue = `github-thread:${alias}:${input.id}`;
      return options.ctx.services.storage.serialize(queue, async () => {
        // Find the thread and its messages.
        const conversation = await refreshConversation(
          services.storage,
          github,
          services.threadSync,
          repo,
          number,
        );
        const root = conversation.inline.find(
          (comment) => !comment.in_reply_to_id && comment.reviewThread?.id === input.id,
        );
        if (!root?.reviewThread)
          throw new TRPCError({ code: "NOT_FOUND", message: "Thread not found in this PR" });
        const comments = conversation.inline.filter(
          (comment) => comment.id === root.id || comment.in_reply_to_id === root.id,
        );

        // Completing never reopens a thread, and only resolves one the reader started.
        const own = Boolean(
          conversation.viewer &&
          conversation.viewer.toLowerCase() === root.user.login.toLowerCase(),
        );
        const resolved = input.complete
          ? root.reviewThread.resolved || (own && root.reviewThread.canResolve)
          : input.resolved!;
        const resolution =
          !input.complete || (own && root.reviewThread.canResolve && !root.reviewThread.resolved)
            ? await services.publication.resolveThread(repo, number, input.id, resolved)
            : root.reviewThread;

        // Keep Biff's saved copy of the thread, and its read receipts, in step with GitHub.
        const storage = options.ctx.services.storage;
        const discussion = await updateDiscussion(storage, alias, (discussion) => {
          for (const thread of discussion.threads)
            if (thread.messages.some((message) => message.published?.id === root.id))
              thread.resolved = resolution.resolved;
          if (input.complete || resolution.resolved) markRead(discussion, input.keys);
        });
        for (const comment of comments) comment.reviewThread = resolution;
        return { ...conversation, commentReads: discussion.commentReads };
      });
    }),

  /** Post a general PR comment, or a reply to a review thread's root comment. */
  postComment: procedure
    .input(
      type({
        pr: PullRequestRef,
        body: CommentText,
        "replyTo?": "number.integer > 0",
        ...SubmissionId,
      }),
    )
    .mutation((options): Promise<GitHubComment> => {
      const input = options.input;
      return options.ctx.services.publication.comment(
        input.pr.repo,
        input.pr.number,
        input.body,
        input.replyTo,
        input.submissionId,
      );
    }),

  /**
   * Publish one line comment immediately, outside a review.
   *
   * A comment with a pending-comment ID is saved in the pending review before publication, and
   * follows its hunk to the PR's current head, so a failed publication never loses it. A retried
   * submission ID recovers an earlier success.
   */
  postInlineComment: procedure
    .input(
      type({
        pr: PullRequestRef,
        commitId: CommitSha,
        comment: PendingCommentInput,
        ...SubmissionId,
      }),
    )
    .mutation(async (options): Promise<GitHubComment> => {
      const input = options.input;
      const services = options.ctx.services;
      const github = services.github;
      const repo = input.pr.repo;
      const number = input.pr.number;
      const submission: ReviewSubmission = {
        event: "COMMENT",
        commitId: input.commitId,
        body: "",
        comments: [input.comment],
      };
      let comment: PendingComment = input.comment;
      let head = input.commitId;

      const receipt = input.submissionId
        ? await services.publication.submittedComment(repo, number, input.submissionId)
        : undefined;
      if (!receipt && comment.id) {
        // Save the comment in the pending review before posting it, so a failed post can't lose it.
        // This holds even for a caller that never saved the pending review.
        await services.threadSync.savePendingReview(repo, number, submission, true);
        const current = await github.pullRequestDiff(repo, number, "all");
        comment = (await services.threadSync.submission(repo, number, submission, current))[0];
        head = current.pr.head.sha;
      }

      const posted =
        receipt ??
        (await services.publication.inlineComment(repo, number, head, comment, input.submissionId));

      // Save GitHub's receipt on the pending comment's message, which carries the submission's marker
      // rather than its own.
      const storage = options.ctx.services.storage;
      await storage.serialize("review", async () =>
        storage.db.transaction(() =>
          saveCommentReceipt(
            storage.db,
            reviewAlias(input.pr),
            posted,
            "inline_comment",
            comment.id,
          ),
        )(),
      );
      notifyDiscussion(storage);
      await services.threadSync.refresh(repo, number);
      return posted;
    }),

  /** Edit or delete one of the reader's published comments, keeping Biff's saved copy in step. */
  editOrDeleteComment: procedure
    .input(
      type({
        pr: PullRequestRef,
        id: "number.integer > 0",
        kind: "'inline' | 'general'",
        action: "'edit' | 'delete'",
        "body?": CommentText,
      }),
    )
    .mutation(async (options): Promise<{ saved: true }> => {
      const input = options.input;
      const publication = options.ctx.services.publication;
      const repo = input.pr.repo;
      const number = input.pr.number;
      if (input.action === "edit" && input.body === undefined)
        throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid comment" });
      const value = input.action === "edit" ? input.body : undefined;
      const storage = options.ctx.services.storage;
      await publication.editOrDeleteComment(repo, number, input.id, input.kind, value);
      // Change GitHub before taking the review queue, then keep Biff's saved copy in step.
      if (input.kind === "inline")
        await updateDiscussion(storage, reviewAlias(input.pr), (discussion) => {
          // editOrDeleteInDiscussion can remove a thread, so iterate over a copy.
          for (const thread of discussion.threads.slice()) {
            const message = thread.messages.find((entry) => entry.published?.id === input.id);
            if (message) editOrDeleteInDiscussion(discussion, thread, message.id, value);
          }
        });
      return { saved: true };
    }),

  /**
   * Move Biff's attachment of a published GitHub thread to a line in the current comparison.
   *
   * `expected` is the attachment the browser last saw, so a concurrent move is rejected rather than overwritten.
   */
  reanchorThread: procedure
    .input(
      type({
        pr: PullRequestRef,
        githubId: "number.integer > 0",
        path: CommentText,
        line: "number.integer > 0",
        side: "'LEFT' | 'RIGHT'",
        commitId: CommitSha,
        baseCommitId: CommitSha,
        expected: {
          path: CommentText,
          line: "number.integer > 0",
          side: "'LEFT' | 'RIGHT'",
          commitId: CommentText,
          baseCommitId: CommentText,
          matched: "boolean",
        },
      }),
    )
    .mutation((options): Promise<CommentAttachment> => {
      const input = options.input;
      return options.ctx.services.threadSync.reanchor(
        input.pr.repo,
        input.pr.number,
        input.githubId,
        { path: input.path, line: input.line, side: input.side },
        input.commitId,
        input.baseCommitId,
        input.expected,
      );
    }),
};
