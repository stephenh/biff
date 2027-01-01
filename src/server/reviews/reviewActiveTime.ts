import type { Storage } from "../database/storage";
import type { ReviewId } from "../../shared/reviews/reviews";
import {
  summarizeActiveTime,
  type ActiveTimeSegment,
  type ActiveTimeSummary,
} from "../../shared/reviews/reviewActiveTime";
import { queryActiveTimeSegments, upsertActiveTimeSegments } from "../stores/reviewActiveTimeStore";

/**
 * Save browser-measured segments for the review and return its new total.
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
      upsertActiveTimeSegments(storage.db, reviewId, segments);
      return activeTimeSummary(storage, reviewId);
    })(),
  );
}

/** Total reading time for one review, summarized from every stored segment. */
export function activeTimeSummary(storage: Storage, reviewId: ReviewId): ActiveTimeSummary {
  return summarizeActiveTime(queryActiveTimeSegments(storage.db, reviewId));
}
