import type { Database } from "bun:sqlite";
import type { ReviewId } from "../../shared/reviews/reviews";

/** Return change IDs in the order Biff first saw them. */
export function queryReviewChanges(db: Database, id: ReviewId): string[] {
  return db
    .query<{ change_id: string }, [string]>(
      "SELECT change_id FROM review_changes WHERE review_id=? ORDER BY position",
    )
    .all(id)
    .map((entry) => entry.change_id);
}

/** Append new changes, keeping each existing change in its original position. */
export function insertReviewChanges(db: Database, reviewId: ReviewId, changes: string[]): void {
  for (const change of changes)
    db.query(`INSERT INTO review_changes (review_id,change_id,position)
      SELECT ?,?,COALESCE(max(position)+1,0) FROM review_changes WHERE review_id=? ON CONFLICT(review_id,change_id) DO NOTHING`).run(
      reviewId,
      change,
      reviewId,
    );
}
