import type { HunkHistory, SeenHunks } from "../../shared/hunkHistory";
import { activeTimeSummary, parseActiveTimeSegments, recordActiveTime } from "../activeTime";
import type { GitHub } from "../github";
import { backfillHunkHistory, readHunkHistory, readSeenHunks, seeHunk } from "../hunkHistory";
import { waitForReviewComparison, waitForReviewState } from "../reviewReconciliation";
import { reviewIdentity } from "../reviewStore";
import { readSinceReview } from "../sinceReview";
import type { Storage } from "../storage";
import { procedure, router } from "./init";
import { PullRequestRef, requireStorage, reviewScope, ReviewRef, WorkspaceReviewRef } from "./refs";
import { ActiveTimeSegment, HunkComparison, UnitIdentity } from "./schemas";
import type { ActiveTimeSummary } from "../../shared/activeTime";
import type { ReviewIdentity } from "../../shared/progress";

/** Procedures that work for both GitHub PRs and local working-copy reviews. */
export const reviewRouter = router({
  /** The durable review lifetime, created on first read, with its linked PR or local bookmark. */
  // Identity creates the lifetime, so local reads accept only durable review IDs, not jj change IDs.
  identity: procedure.input(PullRequestRef.or(WorkspaceReviewRef.merge({ review: /^[a-f0-9]{64}$/ }))).query(async (options): Promise<ReviewIdentity> => {
    return reviewIdentity(requireStorage(options.ctx), await reviewScope(options.ctx, options.input));
  }),

  /** Personal reading time for this lifetime. Totals never wait for hunk reconciliation. */
  activeTime: procedure.input(ReviewRef).query(async (options): Promise<ActiveTimeSummary> => activeTimeSummary(requireStorage(options.ctx), await reviewScope(options.ctx, options.input))),

  /** Save reading segments idempotently by segment ID; the browser sends these with `keepalive` as the page hides. */
  recordActiveTime: procedure.input(ReviewRef.and({ segments: ActiveTimeSegment.array().atMostLength(100) })).mutation(async (options): Promise<ActiveTimeSummary> => {
    return recordActiveTime(requireStorage(options.ctx), await reviewScope(options.ctx, options.input), parseActiveTimeSegments(options.input.segments));
  }),

  /** Hunks the reader has encountered in this comparison, after shared reconciliation has settled. */
  seenHunks: procedure.input(ReviewRef.and(HunkComparison)).query(async (options): Promise<SeenHunks> => {
    const storage = requireStorage(options.ctx);
    const scope = await reviewScope(options.ctx, options.input);
    await waitForReviewState(storage, scope);
    return readSeenHunks(storage.db, scope, { head: options.input.head, base: options.input.base });
  }),

  /** Record that the reader encountered a hunk, once its comparison is classified. */
  seeHunk: procedure.input(ReviewRef.and(HunkComparison).and({ identity: UnitIdentity })).mutation(async (options): Promise<{ seenAt: string }> => {
    const storage = requireStorage(options.ctx);
    const scope = await reviewScope(options.ctx, options.input);
    await waitForReviewComparison(storage, scope);
    return seeHunk(storage, scope, options.input.identity, { head: options.input.head, base: options.input.base });
  }),

  /**
   * Earlier versions of one file's hunks, optionally relative to the displayed comparison.
   *
   * Retained local bodies stay readable offline. For a PR, missing legacy text is recovered once from
   * the last submitted review's patch; a failed recovery is reported without hiding retained versions.
   */
  historicalHunks: procedure.input(ReviewRef.and({ path: "0 < string <= 65000", "comparison?": HunkComparison })).query(async (options): Promise<HunkHistory> => {
    const storage = requireStorage(options.ctx);
    const scope = await reviewScope(options.ctx, options.input);
    await waitForReviewState(storage, scope);
    const pr = "repo" in options.input ? { repo: options.input.repo, number: String(options.input.number) } : undefined;
    return readHistoricalHunks(storage, scope, options.input.path, options.input.comparison, pr && { ...pr, github: options.ctx.services.github });
  }),
});

/** Read retained versions, backfilling legacy PR text from GitHub only when some is missing. */
async function readHistoricalHunks(storage: Storage, scope: string, path: string, comparison: typeof HunkComparison.infer | undefined,
  pr: { repo: string; number: string; github: GitHub } | undefined): Promise<HunkHistory> {
  let retained = readHunkHistory(storage.db, scope, path, comparison);
  if (!retained.missing || !pr) return retained;
  try {
    const viewer = await pr.github.viewerLogin();
    const history = readSinceReview(storage.db, scope, viewer);
    if (history.review) {
      const patch = await pr.github.patch(pr.repo, history.review.base, history.review.head);
      await backfillHunkHistory(storage.db, scope, patch, history.review.head, history.review.base, history.review.submittedAt);
      retained = readHunkHistory(storage.db, scope, path, comparison);
    }
  } catch (cause) {
    // Unavailable legacy evidence must not hide versions already retained locally.
    retained.backfillError = cause instanceof Error ? cause.message : "Could not recover older hunk text";
  }
  return retained;
}

