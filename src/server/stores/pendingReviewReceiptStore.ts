import type { Database } from "bun:sqlite";
import type { ReviewId } from "../../shared/reviews/reviews";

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

/** Move the PR's publication receipts to the local review. */
export function updateMergedPendingReviewReceipts(
  db: Database,
  from: ReviewId,
  to: ReviewId,
): void {
  db.query("UPDATE pending_review_receipts SET review_id=? WHERE review_id=?").run(to, from);
}
