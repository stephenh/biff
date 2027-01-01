import type { Database } from "bun:sqlite";
import type { ReviewId } from "../../shared/reviews/reviews";

/** A review's pending summary, the browser's edit version, and the commit it was written against. */
export interface PendingReviewRow {
  version: number;
  body: string;
  commitId: string;
}

/** Read only the summary and edit version belonging to this review. */
export function queryPendingReview(db: Database, review: ReviewId): PendingReviewRow | undefined {
  const row = db
    .query<{ version: number; body: string; commit_id: string }, [string]>(
      "SELECT version,body,commit_id FROM pending_reviews WHERE review_id=?",
    )
    .get(review);
  return row ? { version: row.version, body: row.body, commitId: row.commit_id } : undefined;
}

/** Replace the review's summary state. */
export function upsertPendingReview(db: Database, review: ReviewId, state: PendingReviewRow): void {
  db.query(`INSERT INTO pending_reviews (review_id,version,body,commit_id) VALUES (?,?,?,?)
      ON CONFLICT(review_id) DO UPDATE SET version=excluded.version,body=excluded.body,commit_id=excluded.commit_id`).run(
    review,
    state.version,
    state.body,
    state.commitId,
  );
}

/**
 * Clear the summary only if its text and version match. Another tab can save the same words.
 * Advance the version so a delayed retry of the last save cannot restore the summary.
 */
export function updateSentSummaryCleared(
  db: Database,
  review: ReviewId,
  sent: string,
  version: number,
): void {
  db.query(
    "UPDATE pending_reviews SET body='',version=version+1 WHERE review_id=? AND body=? AND version=?",
  ).run(review, sent, version);
}

/** Move the pending review from the PR's review to the local review. */
export function updateMergedPendingReview(db: Database, from: ReviewId, to: ReviewId): void {
  db.query("UPDATE pending_reviews SET review_id=? WHERE review_id=?").run(to, from);
}
