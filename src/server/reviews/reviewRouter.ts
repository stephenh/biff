import { refreshConversation } from "../pullRequests/conversationImport";
import type { HunkHistory, SeenHunks } from "../../shared/progress/hunkHistory";
import { type } from "arktype";
import { TRPCError } from "@trpc/server";
import type { FollowUp } from "../../shared/progress/followUps";
import { activeTimeSummary, recordActiveTime } from "../progress/activeTime";
import { readDiscussion } from "../discussions/discussionThreads";
import { followUpHunk, followUps, followUpThread } from "../progress/followUps";
import { hunkApprovals, updateHunkApprovals } from "../progress/logicalHunks";
import { queryPrFileReviewed } from "../progress/hunkStore";
import type { GitHubClient } from "../github/githubClient";
import { backfillHunkHistory, seeHunk } from "../progress/hunkHistory";
import { queryHunkHistory, querySeenHunks } from "../progress/hunkStore";
import {
  reviewReconciliation,
  waitForReviewComparison,
  waitForReviewState,
} from "./reviewReconciliation";
import { markCommentsRead } from "../discussions/commentReads";
import { findOrCreateReview } from "./reviews";
import { readSinceReview } from "../progress/sinceReview";
import type { Storage } from "../database/storage";
import type { ReviewId } from "../../shared/types";
import { reviewDiscussionRouter } from "../discussions/reviewDiscussionRouter";
import { reviewFileRouter } from "./reviewFileRouter";
import { procedure, router } from "../trpc/init";
import {
  DurableReviewRef,
  findOrCreateAliasReviewId,
  findOrCreateReviewId,
  findAliasReviewId,
  findReviewId,
  requestAlias,
  ReviewRef,
} from "../trpc/refs";
import {
  ActiveTimeSegment,
  HunkIdentity,
  Comparison,
  TextHunkIdentity,
  ReadKeys,
} from "../trpc/schemas";
import type { ApiContext } from "../trpc/init";
import { summarizeActiveTime, type ActiveTimeSummary } from "../../shared/progress/activeTime";
import type { ReviewIdentity, ReviewedHunk } from "../../shared/progress/hunkProgress";
import { reviewAlias } from "../../shared/reviewAlias";

/** One file's approval changes; a whole-file action sends each of its units. */
const ApprovalChange = type({ identity: HunkIdentity, reviewed: "boolean" });

/** A follow-up flag on one hunk at a head, or on one local or GitHub thread. */
const FollowUpTarget = type({
  type: "'hunk'",
  identity: TextHunkIdentity,
  head: /^[a-f0-9]{40,64}$/,
}).or({ type: "'thread'", id: /^(?:local:[a-f0-9-]{36}|github:\d+)$/ });
export type FollowUpTarget = typeof FollowUpTarget.infer;

/** Procedures that work for both GitHub PRs and local working-copy reviews. */
export const reviewRouter = router({
  ...reviewDiscussionRouter,
  ...reviewFileRouter,

  /**
   * Mark displayed messages read; replies that arrive later stay unread.
   *
   * The browser reads receipts from the PR conversation or local discussion that it already loads.
   */
  saveCommentReads: procedure
    .input(type({ review: ReviewRef, keys: ReadKeys }))
    .mutation(async (options): Promise<string[]> => {
      return markCommentsRead(
        options.ctx.services.storage,
        await findOrCreateReviewId(options.ctx, options.input.review),
        options.input.keys,
      );
    }),

  /** The logical review, created on first read, with its linked PR or local bookmark. */
  // Identity creates the review, so local reads accept only durable review IDs, not jj change IDs.
  findOrCreate: procedure
    .input(type({ review: DurableReviewRef }))
    .query(async (options): Promise<ReviewIdentity> => {
      return findOrCreateReview(
        options.ctx.services.storage,
        await requestAlias(options.ctx, options.input.review),
      );
    }),

  /** Personal reading time for this review. Totals never wait for hunk reconciliation. */
  activeTime: procedure
    .input(type({ review: ReviewRef }))
    .query(async (options): Promise<ActiveTimeSummary> => {
      const reviewId = await findReviewId(options.ctx, options.input.review);
      return reviewId
        ? activeTimeSummary(options.ctx.services.storage, reviewId)
        : summarizeActiveTime([]);
    }),

  /** Save reading segments idempotently by segment ID; the browser sends these with `keepalive` as the page hides. */
  recordActiveTime: procedure
    .input(type({ review: ReviewRef, segments: ActiveTimeSegment.array().atMostLength(100) }))
    .mutation(async (options): Promise<ActiveTimeSummary> => {
      return recordActiveTime(
        options.ctx.services.storage,
        await findOrCreateReviewId(options.ctx, options.input.review),
        options.input.segments,
      );
    }),

  /** Approved hunks and metadata units. Nothing in reconciliation writes approvals, so this never waits for it. */
  approvals: procedure
    .input(type({ review: ReviewRef }))
    .query(async (options): Promise<ReviewedHunk[]> => {
      const reviewId = await findReviewId(options.ctx, options.input.review);
      return reviewId ? hunkApprovals(options.ctx.services.storage, reviewId) : [];
    }),

  /**
   * Approve or unreview units in one file atomically, then return every approval.
   *
   * For a PR, the file's completion then goes to GitHub's Viewed checkbox. A GitHub failure fails the
   * request after the approvals are saved, so Activity shows it, and Retry sends the batch and the push again.
   */
  saveApprovals: procedure
    .input(
      type({
        review: ReviewRef,
        head: "0 < string <= 200",
        changes: ApprovalChange.array().atMostLength(10000),
      }),
    )
    .mutation(async (options): Promise<ReviewedHunk[]> => {
      const changes = options.input.changes;
      if (changes.some((change) => change.identity.path !== changes[0].identity.path))
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Progress batch must belong to one file",
        });
      const reviewId = await findOrCreateReviewId(options.ctx, options.input.review);
      const approvals = await updateHunkApprovals(
        options.ctx.services.storage,
        reviewId,
        changes,
        options.input.head,
      );
      await pushFileViewed(
        options.ctx,
        options.input.review,
        reviewId,
        changes,
        options.input.head,
      );
      return approvals;
    }),

  /** Personal follow-up flags on hunks and threads, after shared reconciliation has settled. */
  followUps: procedure
    .input(type({ review: ReviewRef }))
    .query(async (options): Promise<FollowUp[]> => {
      const storage = options.ctx.services.storage;
      const alias = await requestAlias(options.ctx, options.input.review);
      await waitForReviewState(storage, alias);
      const reviewId = await findAliasReviewId(options.ctx, alias);
      return reviewId ? followUps(storage, reviewId, reviewSource(options.input.review)) : [];
    }),

  /** Flag or clear one follow-up. Flagging a hunk also approves it, in one durable operation. */
  setFollowUp: procedure
    .input(type({ review: ReviewRef, enabled: "boolean", target: FollowUpTarget }))
    .mutation(async (options): Promise<FollowUp[]> => {
      const storage = options.ctx.services.storage;
      const alias = await requestAlias(options.ctx, options.input.review);
      const reviewId = await findOrCreateAliasReviewId(options.ctx, alias);
      const source = reviewSource(options.input.review);
      const target = options.input.target;
      if (target.type === "hunk") {
        const flagged = await followUpHunk(
          storage,
          reviewId,
          source,
          target.identity,
          target.head,
          options.input.enabled,
        );
        // Flagging approves the hunk, which can complete its file.
        if (options.input.enabled)
          await pushFileViewed(
            options.ctx,
            options.input.review,
            reviewId,
            [{ identity: target.identity, reviewed: true }],
            target.head,
          );
        return flagged;
      }
      const existing = followUps(storage, reviewId, source).find(
        (item) => item.type === "thread" && item.id === target.id,
      );
      if (!options.input.enabled && existing?.type === "thread")
        return followUpThread(storage, reviewId, source, existing, false);
      const thread = await threadFollowUp(options.ctx, options.input.review, alias, target.id);
      return followUpThread(storage, reviewId, source, thread, options.input.enabled);
    }),

  /** Hunks the reader has encountered in this comparison, after shared reconciliation has settled. */
  seenHunks: procedure
    .input(type({ review: ReviewRef }).and(Comparison))
    .query(async (options): Promise<SeenHunks> => {
      const storage = options.ctx.services.storage;
      const comparison = { head: options.input.head, base: options.input.base };
      const alias = await requestAlias(options.ctx, options.input.review);
      await waitForReviewState(storage, alias);
      const reviewId = await findAliasReviewId(options.ctx, alias);
      return reviewId
        ? querySeenHunks(storage.db, reviewId, comparison)
        : { ...comparison, hunks: [] };
    }),

  /** Record that the reader encountered a hunk, once its comparison is classified. */
  seeHunk: procedure
    .input(type({ review: ReviewRef }).and(Comparison).and({ identity: HunkIdentity }))
    .mutation(async (options): Promise<{ seenAt: string }> => {
      const storage = options.ctx.services.storage;
      const alias = await requestAlias(options.ctx, options.input.review);
      await waitForReviewComparison(storage, alias);
      // Only hunks in a recorded comparison can be seen, and a review that doesn't exist yet has recorded none.
      const reviewId = await findAliasReviewId(options.ctx, alias);
      if (!reviewId)
        throw new Error(
          "This hunk is not in the captured comparison. Refresh the review and try again.",
        );
      return seeHunk(storage, reviewId, options.input.identity, {
        head: options.input.head,
        base: options.input.base,
      });
    }),

  /**
   * Earlier versions of one file's hunks, optionally relative to the displayed comparison.
   *
   * Retained local bodies stay readable offline. For a PR, missing legacy text is recovered once from
   * the last submitted review's patch; a failed recovery is reported without hiding retained versions.
   */
  historicalHunks: procedure
    .input(type({ review: ReviewRef, path: "0 < string <= 65000", "comparison?": Comparison }))
    .query(async (options): Promise<HunkHistory> => {
      const storage = options.ctx.services.storage;
      const alias = await requestAlias(options.ctx, options.input.review);
      await waitForReviewState(storage, alias);
      const reviewId = await findAliasReviewId(options.ctx, alias);
      if (!reviewId) return { observations: [], missing: 0 };
      const pr =
        "repo" in options.input.review
          ? { repo: options.input.review.repo, number: String(options.input.review.number) }
          : undefined;
      return readHistoricalHunks(
        storage,
        reviewId,
        options.input.path,
        options.input.comparison,
        pr && { ...pr, github: options.ctx.services.github },
      );
    }),
});

/** Read retained versions, backfilling legacy PR text from GitHub only when some is missing. */
async function readHistoricalHunks(
  storage: Storage,
  reviewId: ReviewId,
  path: string,
  comparison: typeof Comparison.infer | undefined,
  pr: { repo: string; number: string; github: GitHubClient } | undefined,
): Promise<HunkHistory> {
  let retained = queryHunkHistory(storage.db, reviewId, path, comparison);
  if (!retained.missing || !pr) return retained;
  try {
    const viewer = await pr.github.viewer();
    const history = readSinceReview(storage.db, reviewId, viewer);
    if (history.review) {
      const patch = await pr.github.patch(pr.repo, history.review.base, history.review.head);
      await backfillHunkHistory(
        storage.db,
        reviewId,
        patch,
        history.review.head,
        history.review.base,
        history.review.submittedAt,
      );
      retained = queryHunkHistory(storage.db, reviewId, path, comparison);
    }
  } catch (cause) {
    // Unavailable legacy evidence must not hide versions already retained locally.
    retained.backfillError =
      cause instanceof Error ? cause.message : "Could not recover older hunk text";
  }
  return retained;
}

/**
 * Describe a thread for its follow-up from server-side state, never from the browser.
 *
 * Clients cannot invent thread identities: Biff threads must exist in the discussion,
 * and GitHub threads must exist in the PR's conversation.
 */
async function threadFollowUp(
  ctx: ApiContext,
  ref: ReviewRef,
  alias: string,
  id: string,
): Promise<Extract<FollowUp, { type: "thread" }>> {
  const storage = ctx.services.storage;
  if (id.startsWith("local:")) {
    const discussion = await readDiscussion(storage, alias);
    const thread = discussion.threads.find((entry) => `local:${entry.id}` === id);
    if (!thread) throw new TRPCError({ code: "NOT_FOUND", message: "Thread not found" });
    return {
      type: "thread",
      id,
      location: thread.anchor,
      label: thread.messages[0]?.body.slice(0, 120) || "Local thread",
    };
  }
  if (!("repo" in ref))
    throw new TRPCError({ code: "BAD_REQUEST", message: "Open this thread in its PR" });
  const services = ctx.services;
  const conversation = await refreshConversation(
    storage,
    services.github,
    services.threadSync,
    ref.repo,
    String(ref.number),
  );
  const thread = conversation.inline.find(
    (entry) => !entry.in_reply_to_id && `github:${entry.id}` === id,
  );
  if (!thread?.path) throw new TRPCError({ code: "NOT_FOUND", message: "Thread not found" });
  return {
    type: "thread",
    id,
    label: thread.body.slice(0, 120),
    location: {
      path: thread.path,
      line: thread.line ?? thread.original_line ?? 1,
      side: thread.side ?? "RIGHT",
    },
  };
}

/**
 * Set GitHub's Viewed checkbox for a PR file whose saved approvals just changed.
 *
 * Only a batch that moves the file toward its new state pushes: approvals that complete the file mark
 * it, and unreviews that leave it incomplete unmark it. I.e. approving one of three unapproved hunks
 * pushes nothing, and approving the last one marks the file. Resending a batch pushes the same answer
 * again, which is what Retry relies on. Local reviews have no GitHub Viewed state.
 */
async function pushFileViewed(
  ctx: ApiContext,
  ref: ReviewRef,
  reviewId: ReviewId,
  changes: { identity: { path: string }; reviewed: boolean }[],
  head: string,
): Promise<void> {
  if (!("repo" in ref) || !changes.length) return;
  const path = changes[0].identity.path;
  const storage = ctx.services.storage;

  // Only the recorded comparison says which hunks count, so wait for the PR's job to record it.
  // Skip when that job failed or recorded another head: the failure shows its own Retry in Activity,
  // and a tab showing an older push has nothing to say about GitHub's diff. After a restart there
  // is no job, and the viewer asks the reader to reopen the review.
  const alias = reviewAlias(ref);
  await waitForReviewComparison(storage, alias).catch(() => {});
  const job = reviewReconciliation(storage, alias);
  if (job?.state !== "ready" || job.head !== head) return;
  const reviewed = queryPrFileReviewed(storage.db, reviewId, path, head);
  if (!changes.some((change) => change.reviewed === reviewed)) return;
  await ctx.services.github.setFileViewed(ref.repo, String(ref.number), path, reviewed, head);
}

/** Which side's presence a review's follow-ups use: a local review's working copy, or the PR's head. */
function reviewSource(ref: ReviewRef): "local" | "pr" {
  return "repo" in ref ? "pr" : "local";
}
