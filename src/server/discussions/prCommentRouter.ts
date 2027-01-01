import { type } from "arktype";
import { TRPCError } from "@trpc/server";
import type {
  CommentAttachment,
  Conversation,
  GitHubComment,
} from "../../shared/discussions/githubComments";
import {
  resolveComment,
  resolveThread,
  postInlineComment,
  editOrDeleteComment,
} from "../pullRequests/prComments";
import { procedure } from "../trpc/init";
import { PullRequestRef } from "../trpc/refs";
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
      if (!resolveComment(options.ctx.services.storage, input))
        throw new TRPCError({ code: "NOT_FOUND", message: "Comment not found in this PR" });
      return { resolved: input.resolved };
    }),

  resolveThread: procedure
    .input(
      type({
        pr: PullRequestRef,
        id: CommentText,
        resolved: "boolean",
        keys: ReadKeys,
      }),
    )
    .mutation(async (options): Promise<Conversation> => {
      const conversation = await resolveThread(options.ctx.services, options.input);
      if (!conversation)
        throw new TRPCError({ code: "NOT_FOUND", message: "Thread not found in this PR" });
      return conversation;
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

  postInlineComment: procedure
    .input(
      type({
        pr: PullRequestRef,
        commitId: CommitSha,
        comment: PendingCommentInput,
        ...SubmissionId,
      }),
    )
    .mutation((options) => postInlineComment(options.ctx.services, options.input)),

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
      if (input.action === "edit" && input.body === undefined)
        throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid comment" });
      const value = input.action === "edit" ? input.body : undefined;
      await editOrDeleteComment(options.ctx.services, input.pr, input.id, input.kind, value);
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
