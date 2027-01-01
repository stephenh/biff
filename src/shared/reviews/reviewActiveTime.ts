/** The browser and server use the same limit for each active time request. */
export const maxActiveTimeSegments = 100;

/** One contiguous stretch of attention on a review; the browser that measured it chose the ID. */
export interface ActiveTimeSegment {
  id: string;
  /** Displayed comparison head, so time can be split by revision. */
  head: string | null;
  /** Epoch milliseconds. */
  startedAt: number;
  endedAt: number;
}

export interface ActiveTimeSummary {
  totalMs: number;
  lastActiveAt: number | null;
  /** Ordered by when each head first received attention. */
  byHead: Array<{ head: string | null; ms: number }>;
}

/**
 * Total attention without double counting overlapping segments.
 *
 * Only a focused tab records time, so overlaps should not happen. Counting the union
 * keeps a buggy or duplicated client from inflating the total.
 */
export function summarizeActiveTime(segments: ActiveTimeSegment[]): ActiveTimeSummary {
  const sorted = [...segments].sort((a, b) => a.startedAt - b.startedAt);
  const byHead = new Map<string | null, ActiveTimeSegment[]>();
  for (const segment of sorted)
    byHead.set(segment.head, [...(byHead.get(segment.head) ?? []), segment]);
  return {
    totalMs: unionMs(sorted),
    lastActiveAt: sorted.length ? Math.max(...sorted.map((segment) => segment.endedAt)) : null,
    byHead: [...byHead].map(([head, list]) => ({ head, ms: unionMs(list) })),
  };
}

/** Show coarse durations; seconds would only add noise beside review progress. */
export function formatActiveTime(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** Merge segments already sorted by start time, i.e. [0–10] and [5–20] count as 20, not 25. */
function unionMs(sorted: ActiveTimeSegment[]): number {
  let total = 0;
  let start = -Infinity;
  let end = -Infinity;
  for (const segment of sorted) {
    if (segment.startedAt > end) {
      if (end > start) total += end - start;
      start = segment.startedAt;
      end = segment.endedAt;
    } else end = Math.max(end, segment.endedAt);
  }
  if (end > start) total += end - start;
  return total;
}
