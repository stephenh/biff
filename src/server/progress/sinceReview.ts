import type { Database } from "bun:sqlite";
import type { HunkIdentity } from "../../shared/diffs/hunkIdentity";
import type { SinceReview } from "../../shared/progress/sinceReview";
import { queryReconciledCursors, queryReviewPr } from "../stores/reviewStore";
import type { ReviewId } from "../../shared/reviews/reviews";
import {
  queryLatestSubmittedReview,
  queryReviewByGitHubId,
  updateReviewBase,
} from "../stores/prReviewStore";
import {
  updateSinceReviewCleared,
  upsertLogicalHunk,
  queryHunksAtPrHead,
  updateExistingSinceReview,
  updateSinceReviewReset,
  querySinceReviewHunks,
} from "../stores/logicalHunkStore";

/**
 * The hunks the reader is about to submit a review of: those at `head` in the last comparison.
 *
 * Review submission reads them before publishing, because a push can land while GitHub accepts
 * the review. Undefined when the last comparison isn't at this head and base.
 */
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

/**
 * Clear the review's since-review labels unless the reader's latest submitted review recorded its
 * head and base. A review submitted on github.com has no base, so labels from an older Biff review
 * no longer apply.
 */
export function invalidateSinceReview(db: Database, reviewId: ReviewId, viewer: string): void {
  const pr = queryReviewPr(db, reviewId);
  // A review not linked to a PR has no submitted review, so it has no since-review labels.
  const latest = pr ? queryLatestSubmittedReview(db, pr, viewer) : undefined;
  if (!latest?.comparison_base_sha || !latest.commit_sha) updateSinceReviewCleared(db, reviewId);
}

/**
 * The reader's latest submitted review, and each hunk labeled new or existing since it.
 *
 * `present` says the hunk is in the last comparison. A review without a recorded base has no
 * labels.
 */
export function readSinceReview(db: Database, reviewId: ReviewId, viewer: string): SinceReview {
  invalidateSinceReview(db, reviewId, viewer);
  const pr = queryReviewPr(db, reviewId);
  const latest = pr ? queryLatestSubmittedReview(db, pr, viewer) : undefined;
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
      ? querySinceReviewHunks(db, reviewId).map((hunk) => ({
          ...hunk.identity,
          sinceReview: hunk.sinceReview,
          present: hunk.prHead !== null && hunk.prHead === current?.prHead,
        }))
      : [],
  };
}

/**
 * Label the review's hunks new or existing since the review Biff just submitted.
 *
 * The labels come from `units`, the hunks the reader reviewed, never from a later comparison. A
 * push can land while GitHub accepts the review, and its hunks stay new. The caller saves GitHub's
 * receipt in the same transaction. This does nothing once the review has a base, so a retry can't
 * reset the labels twice.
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
  const pr = queryReviewPr(db, reviewId);
  if (!pr) return;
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
