import type { Database } from "bun:sqlite";
import type { ReviewId } from "../../shared/reviews/reviews";

/** The current review for a working copy and bookmark, or undefined before the first snapshot. */
export function queryLocalReview(
  db: Database,
  workingCopyBookmark: string,
): { id: ReviewId; closed: number } | undefined {
  return (
    db
      .query<{ id: ReviewId; closed: number }, [string]>(
        `SELECT r.id,r.closed FROM local_reviews l JOIN reviews r ON r.id=l.review_id
       WHERE l.working_copy_bookmark=?`,
      )
      .get(workingCopyBookmark) ?? undefined
  );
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
