import { type } from "arktype";
import {
  editOrDeleteMessage,
  createThread,
  discussionUpdates,
  publishLocalThread,
  replyToThread,
  resolveLocalThread,
  type DiscussionSource,
} from "./discussionActions";
import { readDiscussion } from "./discussionThreads";
import { waitForReviewState } from "../reviews/reviewReconciliation";
import { CommentText, ReadKeys, RequiredSubmissionId } from "../trpc/schemas";
import { procedure, type ApiContext } from "../trpc/init";
import { DurableReviewRef, requestAlias } from "../trpc/refs";
import type { Discussion } from "../../shared/discussions/discussion";

/** A thread or message ID, which Biff generates as a UUID. */
const LocalId = "0 < string <= 200";

/** One local thread to act on. */
const ThreadRef = type({ review: DurableReviewRef, threadId: LocalId });

/** Procedures for Biff's own comment threads, which work for PRs and local reviews alike. */
export const reviewDiscussionProcedures = {
  /** Every local thread with its messages and read receipts. Reading a PR's discussion waits for shared reconciliation. */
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
      yield* discussionUpdates(options.ctx.services.storage, source.alias, options.signal);
    }),

  /**
   * Start a local thread on lines of the comparison the reader saw. `endLine` defaults to `line`.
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
        body: input.body,
        submissionId: input.submissionId,
      };
      return createThread(
        options.ctx.services.storage,
        services.workspaces,
        services.github,
        await discussionSource(options.ctx, input.review),
        thread,
      );
    }),

  /** Publish a thread's unsent messages to the linked PR. A failure leaves them saved locally. */
  publishThread: procedure.input(ThreadRef).mutation(async (options): Promise<Discussion> => {
    const source = await discussionSource(options.ctx, options.input.review);
    return publishLocalThread(
      options.ctx.services.storage,
      options.ctx.services.github,
      source.alias,
      options.input.threadId,
    );
  }),

  /** Reply to a local thread, which reopens it. A retried `submissionId` adds nothing. */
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
        options.ctx.services.storage,
        options.ctx.services.github,
        source.alias,
        input.threadId,
        input.messageId,
        input.action === "edit" ? input.body : undefined,
      );
    }),

  /** Resolve or reopen a local thread; `keys` are the displayed messages, which become read. */
  resolveLocalThread: procedure
    .input(ThreadRef.and({ resolved: "boolean", keys: ReadKeys }))
    .mutation(async (options): Promise<Discussion> => {
      const input = options.input;
      const source = await discussionSource(options.ctx, input.review);
      return resolveLocalThread(
        options.ctx.services.storage,
        options.ctx.services.github,
        source.alias,
        input.threadId,
        input.resolved,
        input.keys,
      );
    }),
};

/** Name the discussion's review alias and where its threads come from. */
async function discussionSource(ctx: ApiContext, ref: DurableReviewRef): Promise<DiscussionSource> {
  const alias = await requestAlias(ctx, ref);
  return "repo" in ref
    ? { alias, repo: ref.repo, number: String(ref.number) }
    : { alias, workspace: ref.workspace };
}
