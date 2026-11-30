import type { Database } from "bun:sqlite";
import type { Storage } from "./storage";
import { ensureReview, findReview } from "./reviewStore";
import { summarizeActiveTime, type ActiveTimeSegment, type ActiveTimeSummary } from "../shared/activeTime";

const maxSegments = 100;
const maxSegmentMs = 12 * 60 * 60 * 1000;
/** Browsers on other machines may run slightly ahead of the daemon's clock. */
const maxClockLeadMs = 5 * 60 * 1000;

/**
 * Upsert browser-measured segments for the review lifetime and return its new total.
 *
 * Heartbeats and retries resend the same segment ID. The end time only moves forward,
 * so a stale or replayed request cannot shrink a segment.
 */
export function recordActiveTime(storage: Storage, scope: string, segments: ActiveTimeSegment[]): Promise<ActiveTimeSummary> {
  return storage.serialize("review", async () => storage.db.transaction(() => {
    const review = ensureReview(storage.db, scope).id;
    // A segment ID already owned by another lifetime is ignored rather than moved.
    const upsert = storage.db.query(`INSERT INTO review_active_time (review_id,client_id,head_sha,started_at_ms,ended_at_ms) VALUES (?,?,?,?,?)
      ON CONFLICT(client_id) DO UPDATE SET ended_at_ms=max(ended_at_ms,excluded.ended_at_ms) WHERE review_id=excluded.review_id`);
    for (const segment of segments) upsert.run(review, segment.id, segment.head, segment.startedAt, segment.endedAt);
    return summary(storage.db, review);
  })());
}

/** Dashboard and header reads do not allocate lifetimes for unseen reviews. */
export function activeTimeSummary(storage: Storage, scope: string): ActiveTimeSummary {
  const review = findReview(storage.db, scope);
  return review ? summary(storage.db, review.id) : summarizeActiveTime([]);
}

/** Validate untrusted segments before they reach SQLite. */
export function parseActiveTimeSegments(value: unknown, now = Date.now()): ActiveTimeSegment[] {
  if (!Array.isArray(value) || value.length > maxSegments) throw new Error("Invalid active time segments");
  return value.map((entry: unknown) => {
    const segment = entry as Partial<Record<keyof ActiveTimeSegment, unknown>> | null;
    if (!segment || typeof segment !== "object") throw new Error("Invalid active time segment");
    const { id, head, startedAt, endedAt } = segment;
    if (typeof id !== "string" || !/^[\w-]{1,64}$/.test(id)) throw new Error("Invalid active time segment ID");
    if (head !== null && (typeof head !== "string" || !/^[\w-]{1,100}$/.test(head))) throw new Error("Invalid active time head");
    if (!Number.isSafeInteger(startedAt) || !Number.isSafeInteger(endedAt)) throw new Error("Invalid active time range");
    const start = startedAt as number;
    const end = endedAt as number;
    if (start <= 0 || end < start || end - start > maxSegmentMs || end > now + maxClockLeadMs) throw new Error("Invalid active time range");
    return { id, head, startedAt: start, endedAt: end };
  });
}

/** Summarize every segment stored for one canonical lifetime. */
function summary(db: Database, review: string): ActiveTimeSummary {
  const rows = db.query<{ id: string; head: string | null; startedAt: number; endedAt: number }, [string]>(`SELECT client_id AS id,
    head_sha AS head,started_at_ms AS startedAt,ended_at_ms AS endedAt FROM review_active_time WHERE review_id=? ORDER BY started_at_ms`).all(review);
  return summarizeActiveTime(rows);
}
