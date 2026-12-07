import type { Database } from "bun:sqlite";
import type { ReviewId } from "../../shared/reviews/reviews";

/**
 * The review's read receipts, in the order the reader read them.
 *
 * A receipt stays valid when its message hasn't been fetched yet, or was deleted.
 */
export function queryCommentReads(db: Database, reviewId: ReviewId): string[] {
  return db
    .query<{ receipt_key: string }, [string]>(
      "SELECT receipt_key FROM review_comment_reads WHERE review_id=? ORDER BY position",
    )
    .all(reviewId)
    .map((row) => row.receipt_key);
}

/**
 * Add read receipts after the review's last one, without touching the review's own row.
 *
 * A message the reader already read keeps its receipt and its position.
 */
export function insertCommentReads(db: Database, review: ReviewId, keys: string[]): void {
  for (const key of keys)
    db.query(`INSERT INTO review_comment_reads (review_id,receipt_key,position)
    SELECT ?,?,COALESCE(max(position)+1,0) FROM review_comment_reads WHERE review_id=? ON CONFLICT(review_id,receipt_key) DO NOTHING`).run(
      review,
      key,
      review,
    );
}

/** Mark one message unread again. */
export function deleteCommentRead(db: Database, review: ReviewId, key: string): void {
  db.query("DELETE FROM review_comment_reads WHERE review_id=? AND receipt_key=?").run(review, key);
}

/**
 * Move `from`'s read receipts to `to` when two reviews merge.
 *
 * It deletes `from`'s receipts that `to` already has, then updates the rest to belong to `to`.
 */
export function storeMergedCommentReads(db: Database, from: ReviewId, to: ReviewId): void {
  // Drop `from`'s receipts that `to` already has, then move the rest
  // after `to`'s highest position, the same way as commit positions.
  db.query(
    `DELETE FROM review_comment_reads WHERE review_id=? AND receipt_key IN (SELECT receipt_key FROM review_comment_reads WHERE review_id=?)`,
  ).run(from, to);
  db.query(
    `UPDATE review_comment_reads SET review_id=?,position=position+(SELECT COALESCE(max(position)+1,0) FROM review_comment_reads WHERE review_id=?) WHERE review_id=?`,
  ).run(to, to, from);
}
