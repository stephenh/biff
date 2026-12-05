import type { Database } from "bun:sqlite";
import { toHunkIdentity, type HunkIdentity } from "../../shared/diffs/hunkIdentity";
import type { SinceReview } from "../../shared/progress/sinceReview";
import { queryReconciledCursors, queryReviewPr } from "../reviews/reviewStore";
import type { ReviewId } from "../../shared/types";
import {
  queryLatestSubmittedReview,
  queryReviewByGitHubId,
  updateReviewBase,
} from "../pullRequests/pullRequestStore";
import {
  updateSinceReviewCleared,
  upsertLogicalHunk,
  queryHunksAtPrHead,
  updateExistingSinceReview,
  updateSinceReviewReset,
  querySinceReviewHunks,
} from "./hunkStore";

/** Copy the displayed complete inventory before publication can overlap another push. */
export function captureSinceReview(
  db: Database,
  reviewId: ReviewId,
  head: string,
  base: string,
): { base: string; units: HunkIdentity[] } | undefined {
  const cursors = queryReconciledCursors(db, reviewId);
  if (cursors?.prHead !== head || !cursors.prBase || base !== cursors.prBase) return;
  return {
    base: cursors.prBase,
    units: queryHunksAtPrHead(db, reviewId, head),
  };
}

/** A newer external submission must not relabel membership from an older review. */
export function invalidateSinceReview(db: Database, reviewId: ReviewId, viewer: string): void {
  const latest = queryLatestSubmittedReview(db, queryReviewPr(db, reviewId) ?? "", viewer);
  if (!latest?.comparison_base_sha || !latest.commit_sha) updateSinceReviewCleared(db, reviewId);
}

/** Read membership only for the authenticated reader and the current complete comparison. */
export function readSinceReview(db: Database, reviewId: ReviewId, viewer: string): SinceReview {
  invalidateSinceReview(db, reviewId, viewer);
  const latest = queryLatestSubmittedReview(db, queryReviewPr(db, reviewId) ?? "", viewer);
  const current = queryReconciledCursors(db, reviewId);
  const review =
    latest?.comparison_base_sha && latest.commit_sha
      ? {
          id: latest.github_id,
          head: latest.commit_sha,
          base: latest.comparison_base_sha,
          submittedAt: latest.submitted_at,
        }
      : undefined;
  return {
    review,
    head: current?.prHead ?? null,
    base: current?.prBase ?? null,
    hunks: review
      ? querySinceReviewHunks(db, reviewId).map((row) => ({
          ...toHunkIdentity(row),
          sinceReview: row.since_review!,
          present: row.pr_head !== null && row.pr_head === current?.prHead,
        }))
      : [],
  };
}

/**
 * Reset membership from the submitted inventory, never from a later reconciliation.
 *
 * A push can finish while GitHub accepts the review. Its current-only hunks stay new.
 * The receipt and reset share a transaction at the caller; retries cannot reset twice.
 */
export function recordSinceReview(
  db: Database,
  reviewId: ReviewId,
  viewer: string,
  githubId: number,
  head: string,
  base: string,
  units: HunkIdentity[],
): void {
  const pr = queryReviewPr(db, reviewId) ?? "";
  const row = queryReviewByGitHubId(db, pr, githubId);
  if (!row || row.comparison_base_sha || row.commit_sha !== head) return;
  updateReviewBase(db, row.id, base);
  if (queryLatestSubmittedReview(db, pr, viewer)?.id !== row.id) return;
  updateSinceReviewReset(db, reviewId);
  for (const unit of units)
    updateExistingSinceReview(
      db,
      upsertLogicalHunk(db, reviewId, unit),
      row.submitted_at ?? new Date().toISOString(),
    );
}
