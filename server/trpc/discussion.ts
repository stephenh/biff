import { type } from "arktype";
import { changeThreadMessage, createThread, discussionUpdates, publishLocalThread, replyToThread, resolveLocalThread, type DiscussionSource } from "../discussionActions";
import { readDiscussion } from "../discussionThreads";
import { waitForReviewState } from "../reviewReconciliation";
import { CommentText, ReadKeys } from "./comments";
import { procedure, type ApiContext } from "./init";
import { PullRequestRef, requireStorage, reviewScope } from "./refs";
import type { Discussion } from "../../shared/discussion";

/**
 * A PR, or a local review by its durable review ID.
 *
 * Unlike other local procedures, a jj change ID is not accepted: discussions belong to a review lifetime.
 */
const DiscussionRef = PullRequestRef.or({ workspace: "string > 0", review: /^[a-f0-9]{64}$/ });
type DiscussionRef = typeof DiscussionRef.infer;

/** A thread or message ID, which Biff generates as a UUID. */
const LocalId = "0 < string <= 200";

/** One local thread to act on. */
const ThreadRef = DiscussionRef.and({ threadId: LocalId });

/** Procedures for Biff's own comment threads, which work for PRs and local reviews alike. */
export const discussionProcedures = {
  /** Every local thread with its messages and read receipts. Reading a PR's discussion waits for shared reconciliation. */
  discussion: procedure.input(DiscussionRef).query(async (options): Promise<Discussion> => {
    const source = await discussionSource(options.ctx, options.input);
    if ("repo" in source) await waitForReviewState(requireStorage(options.ctx), source.scope);
    return readDiscussion(requireStorage(options.ctx), source.scope);
  }),

  /** The discussion now and after every change, so open tabs see agent replies live. */
  discussionUpdates: procedure.input(DiscussionRef).subscription(async function* (options): AsyncGenerator<Discussion> {
    const source = await discussionSource(options.ctx, options.input);
    if ("repo" in source) await waitForReviewState(requireStorage(options.ctx), source.scope);
    yield* discussionUpdates(requireStorage(options.ctx), source.scope, options.signal);
  }),

  /** Start a local thread on lines of the comparison the reader saw. `endLine` defaults to `line`. */
  createThread: procedure.input(DiscussionRef.and({
    path: CommentText, line: "number.integer > 0", "endLine?": "number.integer > 0", side: "'LEFT' | 'RIGHT'", commitId: CommentText, "baseCommitId?": CommentText, body: CommentText,
  })).mutation(async (options): Promise<Discussion> => {
    const input = options.input;
    const services = options.ctx.services;
    const thread = { path: input.path, line: input.line, endLine: input.endLine, side: input.side, commitId: input.commitId, baseCommitId: input.baseCommitId, body: input.body };
    return createThread(requireStorage(options.ctx), services.workspaces, services.github, await discussionSource(options.ctx, input), thread);
  }),

  /** Publish a thread's unsent messages to the linked PR. A failure leaves them saved locally. */
  publishThread: procedure.input(ThreadRef).mutation(async (options): Promise<Discussion> => {
    const source = await discussionSource(options.ctx, options.input);
    return publishLocalThread(requireStorage(options.ctx), options.ctx.services.github, source.scope, options.input.threadId);
  }),

  /** Reply to a local thread, which reopens it. */
  replyToThread: procedure.input(ThreadRef.and({ body: CommentText })).mutation(async (options): Promise<Discussion> => {
    const source = await discussionSource(options.ctx, options.input);
    return replyToThread(requireStorage(options.ctx), source.scope, options.input.threadId, options.input.body);
  }),

  /** Edit or delete one of the reader's messages; a published message changes on GitHub too. */
  changeThreadMessage: procedure.input(ThreadRef.and({ messageId: LocalId, action: "'edit' | 'delete'", "body?": CommentText })).mutation(async (options): Promise<Discussion> => {
    const input = options.input;
    if (input.action === "edit" && input.body === undefined) throw new Error("Invalid comment text or anchor");
    const source = await discussionSource(options.ctx, input);
    return changeThreadMessage(requireStorage(options.ctx), options.ctx.services.github, source.scope, input.threadId, input.messageId, input.action === "edit" ? input.body : undefined);
  }),

  /** Resolve or reopen a local thread; `keys` are the displayed messages, which become read. */
  resolveLocalThread: procedure.input(ThreadRef.and({ resolved: "boolean", "keys?": ReadKeys })).mutation(async (options): Promise<Discussion> => {
    const input = options.input;
    const source = await discussionSource(options.ctx, input);
    return resolveLocalThread(requireStorage(options.ctx), options.ctx.services.github, source.scope, input.threadId, input.resolved, input.keys);
  }),
};

/** Name the discussion's storage scope and where its threads come from. */
async function discussionSource(ctx: ApiContext, ref: DiscussionRef): Promise<DiscussionSource> {
  const scope = await reviewScope(ctx, ref);
  return "repo" in ref ? { scope, repo: ref.repo, number: String(ref.number) } : { scope, workspace: ref.workspace };
}
