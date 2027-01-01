import type { HunkHistory, SeenHunks } from "../../shared/reviews/logicalHunkObservations";
import { type } from "arktype";
import { TRPCError } from "@trpc/server";
import type {
  FollowUp,
  FollowUpTarget as FollowUpTargetValue,
} from "../../shared/reviews/followUps";
import { activeTimeSummary, recordActiveTime } from "./reviewActiveTime";
import { followUps } from "./followUps";
import { hunkApprovals } from "./logicalHunks";
import { reviewSource, saveApprovals, setFollowUp } from "./reviewProgress";
import { filePredecessors, historicalHunks, seeHunk, seenHunks } from "./logicalHunkObservations";
import { waitForReviewComparison, waitForReviewState } from "./reconciliationJobs";
import { markCommentsRead } from "./reviewCommentReads";
import { findOrCreateReview } from "./reviews";
import type { ReviewIdentity } from "../../shared/reviews/reviews";
import { reviewDiscussionRouter } from "./reviewThreadRouter";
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
  ComparisonHead,
  TextHunkIdentity,
  ReadKeys,
} from "../trpc/schemas";
import {
  maxActiveTimeSegments,
  summarizeActiveTime,
  type ActiveTimeSummary,
} from "../../shared/reviews/reviewActiveTime";
import type { ReviewedHunk } from "../../shared/reviews/logicalHunks";

/** One file's approval changes; a whole-file action sends each of its units. */
const ApprovalChange = type({ identity: HunkIdentity, reviewed: "boolean" });

/** Reviewers can flag a text hunk at the displayed head or a local or GitHub thread. */
const FollowUpTarget = type.declare<FollowUpTargetValue>().type(
  type({
    type: "'hunk'",
    identity: TextHunkIdentity,
    head: ComparisonHead,
  }).or({ type: "'thread'", id: /^(?:local:[a-f0-9-]{36}|github:\d+)$/ }),
);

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
    .mutation(async (options): Promise<ReviewIdentity> => {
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
    .input(
      type({
        review: ReviewRef,
        segments: ActiveTimeSegment.array().atMostLength(maxActiveTimeSegments),
      }),
    )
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

  /** Approve or unreview units in one file atomically, then return every approval. */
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
      return saveApprovals(options.ctx.services, reviewId, options.input);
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
      const alias = await requestAlias(options.ctx, options.input.review);
      const reviewId = await findOrCreateAliasReviewId(options.ctx, alias);
      const flags = await setFollowUp(options.ctx.services, reviewId, alias, options.input);
      if (!flags) throw new TRPCError({ code: "NOT_FOUND", message: "Thread not found" });
      return flags;
    }),

  /** All seen hunks and their presence in this comparison, after shared reconciliation has settled. */
  seenHunks: procedure
    .input(type({ review: ReviewRef }).and(Comparison))
    .query(async (options): Promise<SeenHunks> => {
      const storage = options.ctx.services.storage;
      const comparison = { head: options.input.head, base: options.input.base };
      const alias = await requestAlias(options.ctx, options.input.review);
      await waitForReviewState(storage, alias);
      const reviewId = await findAliasReviewId(options.ctx, alias);
      return seenHunks(storage, reviewId, comparison);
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

  /** Older viewers label every strike as approved. Only send seen versions to viewers that request them. */
  approvedPredecessors: procedure
    .input(
      type({ review: ReviewRef, path: "0 < string <= 65000", "includeSeen?": "boolean" }).and(
        Comparison,
      ),
    )
    .query(async (options) => {
      const input = options.input;
      const reviewId = await findReviewId(options.ctx, input.review);
      return filePredecessors(options.ctx.services.storage, reviewId, input);
    }),

  /** History for seen hunks missing from the displayed comparison or, by default, the latest PR diff. */
  historicalHunks: procedure
    .input(type({ review: ReviewRef, path: "0 < string <= 65000", "comparison?": Comparison }))
    .query(async (options): Promise<HunkHistory> => {
      const storage = options.ctx.services.storage;
      const alias = await requestAlias(options.ctx, options.input.review);
      await waitForReviewState(storage, alias);
      const reviewId = await findAliasReviewId(options.ctx, alias);
      return historicalHunks(storage, reviewId, options.input.path, options.input.comparison);
    }),
});
