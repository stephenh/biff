import type { HunkHistory, SeenHunks } from "../../shared/hunkHistory";
import { type } from "arktype";
import { TRPCError } from "@trpc/server";
import type { FollowUp } from "../../shared/followUps";
import { activeTimeSummary, recordActiveTime } from "../activeTime";
import { readDiscussion } from "../discussionThreads";
import { followUpHunk, followUps, followUpThread } from "../followUps";
import { hunkApprovals, updateHunkApprovals } from "../logicalHunks";
import type { GitHub } from "../github";
import { backfillHunkHistory, readHunkHistory, readSeenHunks, seeHunk } from "../hunkHistory";
import { waitForReviewComparison, waitForReviewState } from "../reviewReconciliation";
import { commentReads, reviewIdentity } from "../reviewStore";
import { readSinceReview } from "../sinceReview";
import type { Storage } from "../storage";
import type { ReviewId } from "../reviewStore";
import { reviewDiscussionProcedures } from "./reviewDiscussion";
import { reviewFileProcedures } from "./reviewFiles";
import { procedure, router } from "./init";
import {
  DurableReviewRef,
  findOrCreateAliasReviewId,
  findOrCreateReviewId,
  findAliasReviewId,
  findReviewId,
  requestAlias,
  ReviewRef,
} from "./refs";
import {
  ActiveTimeSegment,
  ChangeIdentity,
  HunkComparison,
  HunkIdentity,
  ReadKeys,
} from "./schemas";
import type { ApiContext } from "./init";
import { summarizeActiveTime, type ActiveTimeSummary } from "../../shared/activeTime";
import type { ReviewIdentity, ReviewedChange } from "../../shared/progress";

/** One file's approval changes; a whole-file action sends each of its units. */
const ApprovalChange = type({ identity: ChangeIdentity, reviewed: "boolean" });

/** A follow-up flag on one hunk at a head, or on one local or GitHub thread. */
const FollowUpTarget = type({
  type: "'hunk'",
  identity: HunkIdentity,
  head: /^[a-f0-9]{40,64}$/,
}).or({ type: "'thread'", id: /^(?:local:[a-f0-9-]{36}|github:\d+)$/ });
export type FollowUpTarget = typeof FollowUpTarget.infer;

/** Procedures that work for both GitHub PRs and local working-copy reviews. */
export const reviewRouter = router({
  ...reviewDiscussionProcedures,
  ...reviewFileProcedures,

  /**
   * Mark displayed messages read; replies that arrive later stay unread.
   *
   * The browser reads receipts from the PR conversation or local discussion that it already loads.
   */
  saveCommentReads: procedure
    .input(type({ review: ReviewRef, keys: ReadKeys }))
    .mutation(async (options): Promise<string[]> => {
      return commentReads(
        options.ctx.services.storage,
        await findOrCreateReviewId(options.ctx, options.input.review),
        options.input.keys,
      );
    }),

  /** The logical review, created on first read, with its linked PR or local bookmark. */
  // Identity creates the review, so local reads accept only durable review IDs, not jj change IDs.
  identity: procedure
    .input(type({ review: DurableReviewRef }))
    .query(async (options): Promise<ReviewIdentity> => {
      return reviewIdentity(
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

  /** Approved hunks and metadata units, after shared reconciliation has settled. */
  approvals: procedure
    .input(type({ review: ReviewRef }))
    .query(async (options): Promise<ReviewedChange[]> => {
      const storage = options.ctx.services.storage;
      const alias = await requestAlias(options.ctx, options.input.review);
      await waitForReviewState(storage, alias);
      const reviewId = await findAliasReviewId(options.ctx, alias);
      return reviewId ? hunkApprovals(storage, reviewId) : [];
    }),

  /**
   * Approve or unreview units in one file atomically, then return every approval.
   *
   * A PR's saved approvals are what GitHub's Viewed flags follow, so its background sync wakes up.
   */
  saveApprovals: procedure
    .input(
      type({
        review: ReviewRef,
        head: "0 < string <= 200",
        changes: ApprovalChange.array().atMostLength(10000),
      }),
    )
    .mutation(async (options): Promise<ReviewedChange[]> => {
      const changes = options.input.changes;
      if (changes.some((change) => change.identity.path !== changes[0].identity.path))
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Progress batch must belong to one file",
        });
      const approvals = await updateHunkApprovals(
        options.ctx.services.storage,
        await findOrCreateReviewId(options.ctx, options.input.review),
        changes,
        options.input.head,
      );
      if ("repo" in options.input.review) options.ctx.services.githubViewedSync.wake();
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
      if (target.type === "hunk")
        return followUpHunk(
          storage,
          reviewId,
          source,
          target.identity,
          target.head,
          options.input.enabled,
        );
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
    .input(type({ review: ReviewRef }).and(HunkComparison))
    .query(async (options): Promise<SeenHunks> => {
      const storage = options.ctx.services.storage;
      const comparison = { head: options.input.head, base: options.input.base };
      const alias = await requestAlias(options.ctx, options.input.review);
      await waitForReviewState(storage, alias);
      const reviewId = await findAliasReviewId(options.ctx, alias);
      return reviewId
        ? readSeenHunks(storage.db, reviewId, comparison)
        : { ...comparison, hunks: [] };
    }),

  /** Record that the reader encountered a hunk, once its comparison is classified. */
  seeHunk: procedure
    .input(type({ review: ReviewRef }).and(HunkComparison).and({ identity: ChangeIdentity }))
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
    .input(type({ review: ReviewRef, path: "0 < string <= 65000", "comparison?": HunkComparison }))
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
  comparison: typeof HunkComparison.infer | undefined,
  pr: { repo: string; number: string; github: GitHub } | undefined,
): Promise<HunkHistory> {
  let retained = readHunkHistory(storage.db, reviewId, path, comparison);
  if (!retained.missing || !pr) return retained;
  try {
    const viewer = await pr.github.viewerLogin();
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
      retained = readHunkHistory(storage.db, reviewId, path, comparison);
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
 * Clients cannot invent thread identities: local threads must exist in the discussion,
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
  const conversation = await ctx.services.github.conversation(ref.repo, String(ref.number));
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

/** Which side's presence a review's follow-ups use: a local review's working copy, or the PR's head. */
function reviewSource(ref: ReviewRef): "local" | "pr" {
  return "repo" in ref ? "pr" : "local";
}
