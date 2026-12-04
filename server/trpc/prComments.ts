import { type } from "arktype";
import { TRPCError } from "@trpc/server";
import type {
  CommentAttachment,
  Conversation,
  DiscussionComment,
  DraftComment,
  ReviewDraft,
  ReviewSubmission,
} from "../../shared/types";
import { changeMessage } from "../changeDiscussionMessage";
import { receiptSnapshot } from "../commentReadsApi";
import { updateDiscussion } from "../discussionThreads";
import { PrActivity } from "../prActivity";
import { readReviewDraft } from "../reviewDrafts";
import { procedure } from "./init";
import { findOrCreateReviewId, PullRequestRef } from "./refs";
import { reviewAlias } from "../../shared/reviewAlias";
import { CommentText, CommitSha, DraftCommentInput, ReadKeys, SubmissionId } from "./schemas";

/** GitHub's receipt for a published comment, with the saved review draft it was removed from. */
export type PublishedComment = DiscussionComment & { biffDraft?: ReviewDraft };

/** The conversation after a thread resolution, with the activity version and read receipts when storage is available. */
export type ResolvedThread = Conversation & { version?: number; commentReads?: string[] };

/** Procedures that write PR comments and threads to GitHub. */
export const prCommentProcedures = {
  /** Resolve or reopen a general PR comment; this is Biff's personal state and never changes GitHub. */
  resolveComment: procedure
    .input(type({ pr: PullRequestRef, id: "number.integer > 0", resolved: "boolean" }))
    .mutation(async (options): Promise<{ resolved: boolean; version: number }> => {
      const storage = options.ctx.services.storage;
      const alias = reviewAlias(options.input.pr);
      const conversation = await options.ctx.services.github.conversation(
        options.input.pr.repo,
        String(options.input.pr.number),
      );
      const comment = conversation.comments.find((entry) => entry.id === options.input.id);
      if (!comment)
        throw new TRPCError({ code: "NOT_FOUND", message: "Comment not found in this PR" });
      const activities = new PrActivity(storage.db);
      storage.db.transaction(() => {
        activities.comment(alias, comment, "issue_comment");
        activities.resolveComment(alias, options.input.id, options.input.resolved);
      })();
      return { resolved: options.input.resolved, version: activities.version(alias) };
    }),

  /**
   * Resolve or reopen a GitHub review thread, or "complete" it after reading.
   *
   * Completing resolves only a thread the reader started and may resolve, then marks its displayed
   * messages read. Answers the conversation with the thread's new state for optimistic reconciliation.
   */
  resolveThread: procedure
    .input(
      type({
        pr: PullRequestRef,
        id: CommentText,
        "resolved?": "boolean",
        "complete?": "boolean",
        "keys?": ReadKeys,
      }),
    )
    .mutation(async (options): Promise<ResolvedThread> => {
      const input = options.input;
      const github = options.ctx.services.github;
      const repo = input.pr.repo;
      const number = String(input.pr.number);
      const alias = reviewAlias(input.pr);
      if (!input.complete && input.resolved === undefined)
        throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid resolved state" });

      // Resolve and reopen one GitHub thread one request at a time, in the order the server received them. Each reads the
      // conversation, may call GitHub, then updates the local discussion; two tabs toggling one thread must not interleave.
      const queue = `github-thread:${alias}:${input.id}`;
      return options.ctx.services.storage.serialize(queue, async () => {
        // Find the thread and the messages the reader saw in it.
        const conversation = await github.conversation(repo, number);
        const root = conversation.inline.find(
          (comment) => !comment.in_reply_to_id && comment.reviewThread?.id === input.id,
        );
        if (!root?.reviewThread)
          throw new TRPCError({ code: "NOT_FOUND", message: "Thread not found in this PR" });
        const comments = conversation.inline.filter(
          (comment) => comment.id === root.id || comment.in_reply_to_id === root.id,
        );
        const keys = receiptSnapshot(
          input.keys,
          comments.map((comment) => `github:${comment.id}`),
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
            ? await github.resolveThread(repo, number, input.id, resolved)
            : root.reviewThread;

        // Keep linked local threads and read receipts in step with GitHub.
        const storage = options.ctx.services.storage;
        const discussion = await updateDiscussion(storage, alias, (discussion) => {
          for (const thread of discussion.threads)
            if (thread.messages.some((message) => message.published?.id === root.id))
              thread.resolved = resolution.resolved;
          if (input.complete || resolution.resolved)
            discussion.commentReads = [...new Set([...(discussion.commentReads ?? []), ...keys])];
        });
        for (const comment of comments) comment.reviewThread = resolution;
        return {
          ...conversation,
          version: new PrActivity(storage.db).version(alias),
          commentReads: discussion.commentReads,
        };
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
    .mutation((options): Promise<DiscussionComment> => {
      const input = options.input;
      return options.ctx.services.github.comment(
        input.pr.repo,
        String(input.pr.number),
        input.body,
        input.replyTo,
        input.submissionId,
      );
    }),

  /**
   * Publish one line comment immediately, outside a review.
   *
   * A comment with a Biff draft ID is saved before publication and follows its hunk to the PR's current
   * head, so a failed publication never loses it. A retried submission ID recovers an earlier success.
   */
  postInlineComment: procedure
    .input(
      type({
        pr: PullRequestRef,
        commitId: CommitSha,
        comment: DraftCommentInput,
        ...SubmissionId,
      }),
    )
    .mutation(async (options): Promise<PublishedComment> => {
      const input = options.input;
      const github = options.ctx.services.github;
      const repo = input.pr.repo;
      const number = String(input.pr.number);
      const submission: ReviewSubmission = {
        event: "COMMENT",
        commitId: input.commitId,
        body: "",
        comments: [input.comment],
      };
      let comment: DraftComment = input.comment;
      let head = input.commitId;

      const receipt = input.submissionId
        ? await github.submittedComment(repo, number, input.submissionId)
        : undefined;
      if (!receipt && github.threadSync && comment.id) {
        // Admission is independent of GitHub publication, including callers without a prior draft save.
        await github.threadSync.saveDraft(repo, number, submission, true);
        const current = await github.review(repo, number, "all");
        comment = (await github.threadSync.submission(repo, number, submission, current))[0];
        head = current.pr.head.sha;
      }

      const posted =
        receipt ?? (await github.inlineComment(repo, number, head, comment, input.submissionId));
      await github.threadSync?.observe(repo, number, [posted], comment.id);
      const storage = options.ctx.services.storage;
      return {
        ...posted,
        biffDraft: await readReviewDraft(
          storage,
          await findOrCreateReviewId(options.ctx, input.pr),
        ),
      };
    }),

  /** Edit or delete one of the reader's published comments, keeping linked local threads in step. */
  changeComment: procedure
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
      const github = options.ctx.services.github;
      const repo = input.pr.repo;
      const number = String(input.pr.number);
      if (input.action === "edit" && input.body === undefined)
        throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid comment" });
      const value = input.action === "edit" ? input.body : undefined;
      const storage = options.ctx.services.storage;
      if (input.kind === "inline") {
        await updateDiscussion(storage, reviewAlias(input.pr), async (discussion) => {
          const linked = discussion.threads.find((thread) =>
            thread.messages.some((entry) => entry.published?.id === input.id),
          );
          if (linked?.messages.some((entry) => entry.publicationPending))
            throw new Error("Finish the pending publication before changing this thread.");
          await github.changeComment(repo, number, input.id, "inline", value);
          // changeMessage can remove a thread, so iterate over a copy.
          for (const thread of discussion.threads.slice()) {
            const message = thread.messages.find((entry) => entry.published?.id === input.id);
            if (message) changeMessage(discussion.threads, thread, message.id, value);
          }
        });
      } else await github.changeComment(repo, number, input.id, input.kind, value);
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
      const threadSync = options.ctx.services.github.threadSync;
      if (!threadSync)
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Thread attachments are unavailable",
        });
      return threadSync.reanchor(
        input.pr.repo,
        String(input.pr.number),
        input.githubId,
        { path: input.path, line: input.line, side: input.side },
        input.commitId,
        input.baseCommitId,
        input.expected,
      );
    }),
};
