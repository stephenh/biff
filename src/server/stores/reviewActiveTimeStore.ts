import type { Database } from "bun:sqlite";
import type { ActiveTimeSegment } from "../../shared/reviews/reviewActiveTime";
import type { ReviewId } from "../../shared/reviews/reviews";

/**
 * Save browser-measured reading segments for a review.
 *
 * Heartbeats and retries resend the same segment ID, so a segment's end time only moves forward,
 * and a stale or replayed request cannot shrink it. A segment ID that another review already owns
 * is ignored rather than moved.
 */
export function upsertActiveTimeSegments(
  db: Database,
  reviewId: ReviewId,
  segments: ActiveTimeSegment[],
): void {
  const upsert =
    db.query(`INSERT INTO review_active_time (review_id,client_id,head_sha,started_at_ms,ended_at_ms) VALUES (?,?,?,?,?)
    ON CONFLICT(client_id) DO UPDATE SET ended_at_ms=max(ended_at_ms,excluded.ended_at_ms) WHERE review_id=excluded.review_id`);
  for (const segment of segments)
    upsert.run(reviewId, segment.id, segment.head, segment.startedAt, segment.endedAt);
}

/** Move `from`'s reading time to `to` when two reviews merge. Segment IDs are globally unique, so time moves without deduplication. */
export function updateMergedActiveTime(db: Database, from: ReviewId, to: ReviewId): void {
  db.query("UPDATE review_active_time SET review_id=? WHERE review_id=?").run(to, from);
}

/** Every reading segment saved for a review, oldest first. */
export function queryActiveTimeSegments(db: Database, reviewId: ReviewId): ActiveTimeSegment[] {
  return db
    .query<ActiveTimeSegment, [string]>(`SELECT client_id AS id,
    head_sha AS head,started_at_ms AS startedAt,ended_at_ms AS endedAt FROM review_active_time WHERE review_id=? ORDER BY started_at_ms`)
    .all(reviewId);
}
