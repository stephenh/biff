import type { Database } from "bun:sqlite";
import { toHunkIdentity, type HunkIdentity } from "../../shared/diffs/hunkIdentity";
import type { SinceReview } from "../../shared/progress/sinceReview";
import { queryReconciledCursors, queryReviewPr } from "../reviews/reviewStore";
import type { ReviewId } from "../../shared/types";
import {
  updateSinceReviewCleared,
  upsertLogicalHunk,
  queryHunksAtPrHead,
  updateExistingSinceReview,
  updateSinceReviewReset,
  querySinceReviewHunks,
} from "./hunkStore";

interface SubmittedReview {
  id: number;
  github_id: number;
  commit_sha: string | null;
  comparison_base_sha: string | null;
  submitted_at: string | null;
}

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

/** The reader's latest submission on a PR, such as `owner/name/12`. Standalone inline comments create GitHub reviews too; only explicit submissions count. */
export function latestSubmittedReview(
  db: Database,
  pr: string,
  viewer: string,
): SubmittedReview | null {
  return db
    .query<
      SubmittedReview,
      [string, string]
    >(`SELECT id,github_id,commit_sha,comparison_base_sha,submitted_at FROM pr_reviews
    WHERE pr_id=? AND login=? COLLATE NOCASE AND remote_deleted_at IS NULL
      AND state IN ('APPROVED','CHANGES_REQUESTED','COMMENTED','DISMISSED')
      AND (state!='COMMENTED' OR has_body=1 OR comparison_base_sha IS NOT NULL)
    ORDER BY submitted_at DESC,github_id DESC LIMIT 1`)
    .get(pr, viewer);
}

/** A newer external submission must not relabel membership from an older review. */
export function invalidateSinceReview(db: Database, reviewId: ReviewId, viewer: string): void {
  const latest = latestSubmittedReview(db, queryReviewPr(db, reviewId) ?? "", viewer);
  if (!latest?.comparison_base_sha || !latest.commit_sha) updateSinceReviewCleared(db, reviewId);
}

/** Read membership only for the authenticated reader and the current complete comparison. */
export function readSinceReview(db: Database, reviewId: ReviewId, viewer: string): SinceReview {
  invalidateSinceReview(db, reviewId, viewer);
  const latest = latestSubmittedReview(db, queryReviewPr(db, reviewId) ?? "", viewer);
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
  const row = db
    .query<SubmittedReview, [string, number]>(
      "SELECT * FROM pr_reviews WHERE pr_id=? AND github_id=?",
    )
    .get(pr, githubId);
  if (!row || row.comparison_base_sha || row.commit_sha !== head) return;
  db.query("UPDATE pr_reviews SET comparison_base_sha=? WHERE id=?").run(base, row.id);
  if (latestSubmittedReview(db, pr, viewer)?.id !== row.id) return;
  updateSinceReviewReset(db, reviewId);
  for (const unit of units)
    updateExistingSinceReview(
      db,
      upsertLogicalHunk(db, reviewId, unit),
      row.submitted_at ?? new Date().toISOString(),
    );
}
