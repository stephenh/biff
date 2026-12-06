import type { Database } from "bun:sqlite";
import type { ReviewId } from "../../shared/types";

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
 * Move `from`'s pending review to `to` when two reviews merge.
 *
 * It upserts `from`'s summary onto `to`, and inserts the publication receipts `to` lacks.
 */
export function storeMergedPendingReview(db: Database, from: ReviewId, to: ReviewId): void {
  // When both reviews have a pending review, `from`'s replaces `to`'s. When only `to` has
  // one, nothing is inserted and it stays. Their receipts are a union.
  db.query(`INSERT INTO pending_reviews (review_id,version,body,commit_id) SELECT ?,version,body,commit_id FROM pending_reviews WHERE review_id=?
    ON CONFLICT(review_id) DO UPDATE SET version=excluded.version,body=excluded.body,commit_id=excluded.commit_id`).run(
    to,
    from,
  );
  db.query(
    `INSERT INTO pending_review_receipts (review_id,kind,token) SELECT ?,kind,token FROM pending_review_receipts WHERE review_id=? ON CONFLICT DO NOTHING`,
  ).run(to, from);
}
