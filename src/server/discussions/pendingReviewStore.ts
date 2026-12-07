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

/** Clear the summary if it still holds `sent`, keeping text typed since. */
export function updateSentSummaryCleared(db: Database, review: ReviewId, sent: string): void {
  db.query(
    "UPDATE pending_reviews SET body=CASE WHEN body=? THEN '' ELSE body END WHERE review_id=?",
  ).run(sent, review);
}

/** Record a publication once. Returns false when it was already recorded. */
export function insertPublicationReceipt(
  db: Database,
  review: ReviewId,
  publicationId: number,
): boolean {
  const inserted = db
    .query(
      "INSERT INTO pending_review_receipts (review_id,kind,token) VALUES (?,'publication',?) ON CONFLICT DO NOTHING",
    )
    .run(review, String(publicationId));
  return inserted.changes > 0;
}

/**
 * Move `from`'s pending review and its publication receipts to `to` when two reviews merge.
 *
 * Only the PR page writes a pending review, and it finds the review through the PR's alias. A
 * merge's `to` is a local review that has no PR yet, and a PR alias never points at such a
 * review. So `to` never has a pending review or receipts of its own.
 */
export function updateMergedPendingReview(db: Database, from: ReviewId, to: ReviewId): void {
  db.query("UPDATE pending_reviews SET review_id=? WHERE review_id=?").run(to, from);
  db.query("UPDATE pending_review_receipts SET review_id=? WHERE review_id=?").run(to, from);
}
