import { type } from "arktype";
import { TRPCError } from "@trpc/server";
import type { CommentAttachment, Conversation, DiscussionComment, DraftComment, ReviewDraft, ReviewSubmission } from "../../shared/types";
import { changeMessage } from "../commentEdits";
import { receiptSnapshot } from "../commentReadsApi";
import { updateDiscussion } from "../discussionThreads";
import type { GitHub } from "../github";
import { PrActivity } from "../prActivity";
import { readReviewDraft } from "../reviewDrafts";
import { commentReads } from "../reviewStore";
import { waitForReviewState } from "../reviewReconciliation";
import { procedure } from "./init";
import { PullRequestRef, requireStorage, reviewScope, ReviewRef } from "./refs";

/** GitHub's receipt for a published comment, with the saved review draft it was removed from. */
export type PublishedComment = DiscussionComment & { biffDraft?: ReviewDraft };

/** The conversation after a thread resolution, with the activity version and read receipts when storage is available. */
export type ResolvedThread = Conversation & { version?: number; commentReads?: string[] };

/** Comment and anchor text: present, not only whitespace, and within GitHub's limit. */
export const CommentText = type("string.nonblank").and("string <= 65000");

/** A full Git commit SHA, as GitHub's review APIs require. */
export const CommitSha = /^[a-f0-9]{40}$/;

/**
 * A line comment as the browser submits it, keeping only the fields GitHub publication uses.
 *
 * `id` is Biff's stable draft identity; `commitId` and `baseCommitId` pin the comparison it was written against.
 */
export const DraftCommentInput = type({
  "+": "delete",
  path: CommentText,
  line: "number.integer > 0",
  side: "'LEFT' | 'RIGHT'",
  body: CommentText,
  "id?": /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/,
  "commitId?": CommitSha,
  "baseCommitId?": CommitSha,
  // Only `true` matters; `false` behaves as absent, as the old hand validation did.
  "reanchor?": "boolean",
});

/** Receipt keys for displayed messages, such as `github:42` or `general:7`. */
export const ReadKeys = type("0 < string <= 200").array().atMostLength(10000);

/** A browser-generated ID that makes a publication safe to retry after a lost response. */
export const SubmissionId = { "submissionId?": "string.uuid" } as const;

/** Thread resolutions for one PR thread run in admission order, across tabs and retries. */
const threadWrites = new WeakMap<GitHub, Map<string, Promise<unknown>>>();

/** Procedures that read and acknowledge comments; they work for PRs and local reviews alike. */
export const commentReadProcedures = {
  /** Message read receipts. Local reads wait for shared reconciliation, as their route always did. */
  commentReads: procedure.input(ReviewRef).query(async (options): Promise<string[]> => {
    const storage = requireStorage(options.ctx);
    const scope = await reviewScope(options.ctx, options.input);
    if (!("repo" in options.input)) await waitForReviewState(storage, scope);
    return commentReads(storage, scope);
  }),

  /** Mark displayed messages read; replies that arrive later stay unread. */
  saveCommentReads: procedure.input(ReviewRef.and({ keys: ReadKeys })).mutation(async (options): Promise<string[]> => {
    return commentReads(requireStorage(options.ctx), await reviewScope(options.ctx, options.input), options.input.keys);
  }),
};

/** Procedures that write PR comments and threads to GitHub. */
export const prCommentProcedures = {
  /** Resolve or reopen a general PR comment; this is Biff's personal state and never changes GitHub. */
  resolveComment: procedure.input(PullRequestRef.and({ id: "number.integer > 0", resolved: "boolean" })).mutation(async (options): Promise<{ resolved: boolean; version: number }> => {
    const storage = requireStorage(options.ctx);
    const scope = await reviewScope(options.ctx, options.input);
    const conversation = await options.ctx.services.github.conversation(options.input.repo, String(options.input.number));
    const comment = conversation.comments.find((entry) => entry.id === options.input.id);
    if (!comment) throw new TRPCError({ code: "NOT_FOUND", message: "Comment not found in this PR" });
    const activities = new PrActivity(storage.db);
    storage.db.transaction(() => {
      activities.comment(scope, comment, "issue_comment");
      activities.resolveComment(scope, options.input.id, options.input.resolved);
    })();
    return { resolved: options.input.resolved, version: activities.version(scope) };
  }),

  /**
   * Resolve or reopen a GitHub review thread, or "complete" it after reading.
   *
   * Completing resolves only a thread the reader started and may resolve, then marks its displayed
   * messages read. Answers the conversation with the thread's new state for optimistic reconciliation.
   */
  resolveThread: procedure.input(PullRequestRef.and({ id: CommentText, "resolved?": "boolean", "complete?": "boolean", "keys?": ReadKeys })).mutation(async (options): Promise<ResolvedThread> => {
    const input = options.input;
    const github = options.ctx.services.github;
    const repo = input.repo;
    const number = String(input.number);
    const scope = await reviewScope(options.ctx, input);
    if (!input.complete && input.resolved === undefined) throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid resolved state" });

    return serializeThread(github, `${scope}:${input.id}`, async () => {
      // Find the thread and the messages the reader saw in it.
      const conversation = await github.conversation(repo, number);
      const root = conversation.inline.find((comment) => !comment.in_reply_to_id && comment.reviewThread?.id === input.id);
      if (!root?.reviewThread) throw new TRPCError({ code: "NOT_FOUND", message: "Thread not found in this PR" });
      const comments = conversation.inline.filter((comment) => comment.id === root.id || comment.in_reply_to_id === root.id);
      const keys = receiptSnapshot(input.keys, comments.map((comment) => `github:${comment.id}`));

      // Completing never reopens a thread, and only resolves one the reader started.
      const own = Boolean(conversation.viewer && conversation.viewer.toLowerCase() === root.user.login.toLowerCase());
      const resolved = input.complete ? root.reviewThread.resolved || (own && root.reviewThread.canResolve) : input.resolved!;
      const resolution = !input.complete || (own && root.reviewThread.canResolve && !root.reviewThread.resolved)
        ? await github.resolveThread(repo, number, input.id, resolved) : root.reviewThread;

      // Keep linked local threads and read receipts in step with GitHub.
      const storage = options.ctx.services.storage;
      if (storage) await updateDiscussion(storage, scope, (discussion) => {
        for (const thread of discussion.threads) if (thread.messages.some((message) => message.published?.id === root.id)) thread.resolved = resolution.resolved;
        if (input.complete || resolution.resolved) discussion.commentReads = [...new Set([...(discussion.commentReads ?? []), ...keys])];
      });
      for (const comment of comments) comment.reviewThread = resolution;
      return { ...conversation, version: storage ? new PrActivity(storage.db).version(scope) : undefined, commentReads: storage ? await commentReads(storage, scope) : undefined };
    });
  }),

  /** Post a general PR comment, or a reply to a review thread's root comment. */
  postComment: procedure.input(PullRequestRef.and({ body: CommentText, "replyTo?": "number.integer > 0", ...SubmissionId })).mutation((options): Promise<DiscussionComment> => {
    const input = options.input;
    return options.ctx.services.github.comment(input.repo, String(input.number), input.body, input.replyTo, input.submissionId);
  }),

  /**
   * Publish one line comment immediately, outside a review.
   *
   * A comment with a Biff draft ID is saved before publication and follows its hunk to the PR's current
   * head, so a failed publication never loses it. A retried submission ID recovers an earlier success.
   */
  postInlineComment: procedure.input(PullRequestRef.and({ commitId: CommitSha, comment: DraftCommentInput, ...SubmissionId })).mutation(async (options): Promise<PublishedComment> => {
    const input = options.input;
    const github = options.ctx.services.github;
    const repo = input.repo;
    const number = String(input.number);
    const submission: ReviewSubmission = { event: "COMMENT", commitId: input.commitId, body: "", comments: [input.comment] };
    let comment: DraftComment = input.comment;
    let head = input.commitId;

    const receipt = input.submissionId ? await github.submittedComment(repo, number, input.submissionId) : undefined;
    if (!receipt && github.threadSync && comment.id) {
      // Admission is independent of GitHub publication, including callers without a prior draft save.
      await github.threadSync.saveDraft(repo, number, submission, true);
      const current = await github.review(repo, number, "all");
      comment = (await github.threadSync.submission(repo, number, submission, current))[0];
      head = current.pr.head.sha;
    }

    const posted = receipt ?? await github.inlineComment(repo, number, head, comment, input.submissionId);
    await github.threadSync?.observe(repo, number, [posted], comment.id);
    const storage = options.ctx.services.storage;
    return { ...posted, ...(storage ? { biffDraft: await readReviewDraft(storage, await reviewScope(options.ctx, input)) } : {}) };
  }),

  /** Edit or delete one of the reader's published comments, keeping linked local threads in step. */
  changeComment: procedure.input(PullRequestRef.and({ id: "number.integer > 0", kind: "'inline' | 'general'", action: "'edit' | 'delete'", "body?": CommentText })).mutation(async (options): Promise<{ saved: true }> => {
    const input = options.input;
    const github = options.ctx.services.github;
    const repo = input.repo;
    const number = String(input.number);
    if (input.action === "edit" && input.body === undefined) throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid comment" });
    const value = input.action === "edit" ? input.body : undefined;
    const storage = options.ctx.services.storage;
    if (storage && input.kind === "inline") {
      await updateDiscussion(storage, await reviewScope(options.ctx, input), async (discussion) => {
        const linked = discussion.threads.find((thread) => thread.messages.some((entry) => entry.published?.id === input.id));
        if (linked?.messages.some((entry) => entry.publicationPending)) throw new Error("Finish the pending publication before changing this thread.");
        await github.changeComment(repo, number, input.id, "inline", value);
        for (const thread of [...discussion.threads]) {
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
  reanchorThread: procedure.input(PullRequestRef.and({
    githubId: "number.integer > 0", path: CommentText, line: "number.integer > 0", side: "'LEFT' | 'RIGHT'", commitId: CommitSha, baseCommitId: CommitSha,
    expected: { path: CommentText, line: "number.integer > 0", side: "'LEFT' | 'RIGHT'", commitId: CommentText, baseCommitId: CommentText, matched: "boolean" },
  })).mutation((options): Promise<CommentAttachment> => {
    const input = options.input;
    const threadSync = options.ctx.services.github.threadSync;
    if (!threadSync) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Thread attachments are unavailable" });
    return threadSync.reanchor(input.repo, String(input.number), input.githubId, { path: input.path, line: input.line, side: input.side }, input.commitId, input.baseCommitId, input.expected);
  }),
};

/** Preserve server admission order across tabs, including idempotent retries after remote success. */
function serializeThread<T>(github: GitHub, key: string, operation: () => Promise<T>): Promise<T> {
  let writes = threadWrites.get(github);
  if (!writes) { writes = new Map(); threadWrites.set(github, writes); }
  const previous = writes.get(key);
  const task = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(operation);
  writes.set(key, task);
  void task.finally(() => { if (writes.get(key) === task) writes.delete(key); }).catch(() => {});
  return task;
}
