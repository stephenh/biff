import { type } from "arktype";
import {
  editOrDeleteMessage,
  createThread,
  discussionUpdates,
  publishBiffThread,
  replyToThread,
  resolveBiffThread,
  type DiscussionSource,
} from "./discussionActions";
import { readDiscussion } from "./discussionThreads";
import { waitForReviewState } from "../reviews/reconciliationJobs";
import { CommentText, ReadKeys, RequiredSubmissionId } from "../trpc/schemas";
import { procedure, stopSignal, type ApiContext } from "../trpc/init";
import type { ReviewRef } from "../../shared/reviews/reviews";
import { DurableReviewRef, requestAlias } from "../trpc/refs";
import type { Discussion } from "../../shared/discussions/discussion";

/** A thread or message ID, which Biff generates as a UUID. */
const LocalId = "0 < string <= 200";

/** One Biff thread to act on. */
const ThreadRef = type({ review: DurableReviewRef, threadId: LocalId });

/** Procedures for Biff's own comment threads, which work for PRs and local reviews alike. */
export const reviewDiscussionRouter = {
  /**
   * Every anchored thread with its messages and read receipts; views show only the Biff threads.
   *
   * Reading a PR's discussion first waits for its thread attachments; see `waitForReviewState`.
   */
  discussion: procedure
    .input(type({ review: DurableReviewRef }))
    .query(async (options): Promise<Discussion> => {
      const source = await discussionSource(options.ctx, options.input.review);
      if ("repo" in source) await waitForReviewState(options.ctx.services.storage, source.alias);
      return readDiscussion(options.ctx.services.storage, source.alias);
    }),

  /** The discussion now and after every change, so open tabs see agent replies live. */
  discussionUpdates: procedure
    .input(type({ review: DurableReviewRef }))
    .subscription(async function* (options): AsyncGenerator<Discussion> {
      const source = await discussionSource(options.ctx, options.input.review);
      if ("repo" in source) await waitForReviewState(options.ctx.services.storage, source.alias);
      const signal = stopSignal(options);
      yield* discussionUpdates(options.ctx.services.storage, source.alias, signal);
      // Throwing an AbortError ends the stream without tRPC's "return" event. A browser that
      // hears "return" stops following, but one whose stream just ends reconnects, as it should
      // when the daemon restarts.
      signal.throwIfAborted();
    }),

  /**
   * Start a Biff thread on lines of the comparison the reader saw. `endLine` defaults to `line`.
   *
   * A retried `submissionId` returns the thread its first attempt saved, even if the comparison has since changed.
   */
  createThread: procedure
    .input(
      type({
        review: DurableReviewRef,
        path: CommentText,
        line: "number.integer > 0",
        "endLine?": "number.integer > 0",
        side: "'LEFT' | 'RIGHT'",
        commitId: CommentText,
        "baseCommitId?": CommentText,
        "snapshotId?": /^[a-f0-9-]{36}$/,
        body: CommentText,
        ...RequiredSubmissionId,
      }),
    )
    .mutation(async (options): Promise<Discussion> => {
      const input = options.input;
      const services = options.ctx.services;
      const thread = {
        path: input.path,
        line: input.line,
        endLine: input.endLine,
        side: input.side,
        commitId: input.commitId,
        baseCommitId: input.baseCommitId,
        snapshotId: input.snapshotId,
        body: input.body,
        submissionId: input.submissionId,
      };
      return createThread(services, await discussionSource(options.ctx, input.review), thread);
    }),

  /** Publish a thread's unsent messages to the linked PR. A failure leaves them saved locally. */
  publishThread: procedure.input(ThreadRef).mutation(async (options): Promise<Discussion> => {
    const source = await discussionSource(options.ctx, options.input.review);
    return publishBiffThread(options.ctx.services, source.alias, options.input.threadId);
  }),

  /** Reply to a Biff thread, which reopens it. A retried `submissionId` adds nothing. */
  replyToThread: procedure
    .input(ThreadRef.and({ body: CommentText, ...RequiredSubmissionId }))
    .mutation(async (options): Promise<Discussion> => {
      const source = await discussionSource(options.ctx, options.input.review);
      return replyToThread(
        options.ctx.services.storage,
        source.alias,
        options.input.threadId,
        options.input.body,
        options.input.submissionId,
      );
    }),

  /** Edit or delete one of the reader's messages; a published message changes on GitHub too. */
  editOrDeleteMessage: procedure
    .input(ThreadRef.and({ messageId: LocalId, action: "'edit' | 'delete'", "body?": CommentText }))
    .mutation(async (options): Promise<Discussion> => {
      const input = options.input;
      if (input.action === "edit" && input.body === undefined)
        throw new Error("Invalid comment text or anchor");
      const source = await discussionSource(options.ctx, input.review);
      return editOrDeleteMessage(
        options.ctx.services,
        source.alias,
        input.threadId,
        input.messageId,
        input.action === "edit" ? input.body : undefined,
      );
    }),

  /** Resolve or reopen a Biff thread; `keys` are the displayed messages, which become read. */
  resolveBiffThread: procedure
    .input(ThreadRef.and({ resolved: "boolean", keys: ReadKeys }))
    .mutation(async (options): Promise<Discussion> => {
      const input = options.input;
      const source = await discussionSource(options.ctx, input.review);
      return resolveBiffThread(
        options.ctx.services,
        source.alias,
        input.threadId,
        input.resolved,
        input.keys,
      );
    }),
};

/** Name the discussion's review alias and where its threads come from. */
async function discussionSource(ctx: ApiContext, ref: ReviewRef): Promise<DiscussionSource> {
  const alias = await requestAlias(ctx, ref);
  return "repo" in ref
    ? { alias, repo: ref.repo, number: ref.number }
    : { alias, workingCopy: ref.workingCopy };
}
