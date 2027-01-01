import type { Database } from "bun:sqlite";
import type { ReviewId } from "../../shared/reviews/reviews";

/** The current review for a working copy and bookmark, or undefined before the first snapshot. */
export function queryLocalReviewId(
  db: Database,
  workingCopyBookmark: string,
): ReviewId | undefined {
  return db
    .query<{ review_id: ReviewId }, [string]>(
      "SELECT review_id FROM local_reviews WHERE working_copy_bookmark=?",
    )
    .get(workingCopyBookmark)?.review_id;
}

/** Point the bookmark at its new review. */
export function upsertLocalReview(
  db: Database,
  workingCopyBookmark: string,
  newId: ReviewId,
): void {
  db.query(
    "INSERT INTO local_reviews (working_copy_bookmark,review_id) VALUES (?,?) ON CONFLICT(working_copy_bookmark) DO UPDATE SET review_id=excluded.review_id",
  ).run(workingCopyBookmark, newId);
}

/** Redirect the original bookmarks to the merged review. */
export function updateMergedLocalReviews(db: Database, from: ReviewId, to: ReviewId): void {
  db.query("UPDATE local_reviews SET review_id=? WHERE review_id=?").run(to, from);
}
