import type { Database } from "bun:sqlite";
import type { ReviewId } from "../../shared/reviews/reviews";

/** The head and base the review's attachments were last synced to. */
export function queryAttachmentHead(
  db: Database,
  reviewId: ReviewId,
): { head: string; base: string } | undefined {
  return (
    db
      .query<{ head: string; base: string }, [string]>(
        "SELECT head,base FROM thread_attachment_heads WHERE review_id=?",
      )
      .get(reviewId) ?? undefined
  );
}

/** Record the head and base the review's attachments now follow. */
export function upsertAttachmentHead(
  db: Database,
  reviewId: ReviewId,
  head: string,
  base: string,
): void {
  db.query(
    "INSERT INTO thread_attachment_heads VALUES (?,?,?) ON CONFLICT(review_id) DO UPDATE SET head=excluded.head,base=excluded.base",
  ).run(reviewId, head, base);
}
