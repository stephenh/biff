import type { Database } from "bun:sqlite";
import type { Storage } from "../database/storage";
import type { ReviewId } from "../../shared/types";
import {
  summarizeActiveTime,
  type ActiveTimeSegment,
  type ActiveTimeSummary,
} from "../../shared/progress/activeTime";

/**
 * Upsert browser-measured segments for the review and return its new total.
 *
 * Heartbeats and retries resend the same segment ID. The end time only moves forward,
 * so a stale or replayed request cannot shrink a segment.
 */
export function recordActiveTime(
  storage: Storage,
  reviewId: ReviewId,
  segments: ActiveTimeSegment[],
): Promise<ActiveTimeSummary> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => {
      // A segment ID already owned by another review is ignored rather than moved.
      const upsert = storage.db
        .query(`INSERT INTO review_active_time (review_id,client_id,head_sha,started_at_ms,ended_at_ms) VALUES (?,?,?,?,?)
      ON CONFLICT(client_id) DO UPDATE SET ended_at_ms=max(ended_at_ms,excluded.ended_at_ms) WHERE review_id=excluded.review_id`);
      for (const segment of segments)
        upsert.run(reviewId, segment.id, segment.head, segment.startedAt, segment.endedAt);
      return activeTimeSummary(storage, reviewId);
    })(),
  );
}

/** Move `from`'s reading time to `to` when two reviews merge. Segment IDs are globally unique, so time moves without deduplication. */
export function moveActiveTime(db: Database, from: ReviewId, to: ReviewId): void {
  db.query("UPDATE review_active_time SET review_id=? WHERE review_id=?").run(to, from);
}

/** Total reading time for one review, summarized from every stored segment. */
export function activeTimeSummary(storage: Storage, reviewId: ReviewId): ActiveTimeSummary {
  const rows = storage.db
    .query<
      { id: string; head: string | null; startedAt: number; endedAt: number },
      [string]
    >(`SELECT client_id AS id,
    head_sha AS head,started_at_ms AS startedAt,ended_at_ms AS endedAt FROM review_active_time WHERE review_id=? ORDER BY started_at_ms`)
    .all(reviewId);
  return summarizeActiveTime(rows);
}
