import {
  maxActiveTimeSegments,
  type ActiveTimeSegment,
} from "../../shared/reviews/reviewActiveTime";
import { notifyResource } from "../resources/resourceEvents";
import type { ReviewRef } from "../../shared/reviews/reviews";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import { trpcKeepalive } from "../resources/trpc";
import { isJsonObject, readJson } from "../resources/browserStorage";

/** Reading a long hunk without touching anything is normal; this long without input is not. */
export const idleMs = 120_000;
/** Once idle, credit only this long after the last input rather than the whole idle window. */
export const idleGraceMs = 30_000;
export const activeTimeChannel = "biff-active-time";

const outboxPrefix = "biff-active-time:";
/** Entries a server keeps rejecting must not be retried forever. */
const outboxMaxAgeMs = 7 * 24 * 60 * 60 * 1000;

interface OutboxEntry {
  review: ReviewRef;
  segment: ActiveTimeSegment;
}

/**
 * Turn attention signals from one focused tab into contiguous segments.
 *
 * The caller only reports input while the tab is visible and focused. A segment ends when
 * attention stops, the displayed head changes, or input stops for longer than `idleMs`.
 * I.e. input at 0s and a tick at 90s gives 0–90s; input at 0s and a tick at 150s gives 0–30s.
 */
export class ActiveTimeTracker {
  private segment?: ActiveTimeSegment;
  private lastInput = 0;
  private closed: ActiveTimeSegment[] = [];

  constructor(private createId: () => string = () => crypto.randomUUID()) {}

  /** Extend the current segment, or start one after idleness or a head change. */
  input(now: number, head: string | null): void {
    if (!this.segment || this.segment.head !== head || now - this.lastInput > idleMs) {
      this.stop(now);
      this.segment = { id: this.createId(), head, startedAt: now, endedAt: now };
    }
    this.lastInput = now;
    this.segment.endedAt = Math.max(this.segment.endedAt, now);
  }

  /** Credit reading time while recent input continues; close the segment once idle. */
  tick(now: number): void {
    const segment = this.segment;
    if (!segment) return;
    if (now - this.lastInput <= idleMs) {
      segment.endedAt = Math.max(segment.endedAt, now);
      return;
    }
    segment.endedAt = Math.max(segment.endedAt, Math.min(now, this.lastInput + idleGraceMs));
    this.closed.push(segment);
    this.segment = undefined;
  }

  /** Focus loss, a hidden tab, a head change, or unmount ends the segment immediately. */
  stop(now: number): void {
    this.tick(now);
    if (this.segment) this.closed.push(this.segment);
    this.segment = undefined;
  }

  /** Snapshot segments that need saving: newly closed ones plus the open one. */
  take(): ActiveTimeSegment[] {
    const taken = [...this.closed, ...(this.segment ? [{ ...this.segment }] : [])];
    this.closed = [];
    return taken;
  }
}

/**
 * Save segments to localStorage so a reload or crash loses at most one heartbeat.
 *
 * Each segment has its own key. Only the focused tab writes segments, and keys never
 * collide, so tabs need no shared read-modify-write of one outbox array.
 */
export function saveActiveTime(
  review: ReviewRef,
  segments: ActiveTimeSegment[],
  storage: Storage = localStorage,
): void {
  for (const segment of segments)
    storage.setItem(
      outboxPrefix + segment.id,
      JSON.stringify({ review, segment } satisfies OutboxEntry),
    );
}

/**
 * Send each review's saved segments in batches. Remove a batch once the server acknowledges it.
 *
 * Writes are idempotent, so overlapping flushes from several tabs are harmless. An entry
 * that grew while its request was in flight stays for the next flush.
 */
export async function flushActiveTime(
  storage: Storage = localStorage,
  now = Date.now(),
): Promise<void> {
  const batches: OutboxEntry[][] = [];
  const currentBatch = new Map<string, OutboxEntry[]>();
  for (const key of outboxKeys(storage)) {
    const entry = readEntry(storage, key);
    if (!entry || now - entry.segment.endedAt > outboxMaxAgeMs) {
      storage.removeItem(key);
      continue;
    }
    const alias = reviewAlias(entry.review);
    let batch = currentBatch.get(alias);
    // A long offline session can exceed the server's limit for one request.
    if (!batch || batch.length === maxActiveTimeSegments) {
      batch = [];
      currentBatch.set(alias, batch);
      batches.push(batch);
    }
    batch.push(entry);
  }

  // Failures stay in the outbox; the next heartbeat or page load retries them.
  const sent = await Promise.allSettled(
    batches.map(async (entries) => {
      await trpcKeepalive.review.recordActiveTime.mutate({
        review: entries[0].review,
        segments: entries.map((entry) => entry.segment),
      });
      for (const entry of entries) {
        if (
          readEntry(storage, outboxPrefix + entry.segment.id)?.segment.endedAt ===
          entry.segment.endedAt
        )
          storage.removeItem(outboxPrefix + entry.segment.id);
      }
    }),
  );
  if (sent.some((result) => result.status === "fulfilled")) notifyResource(activeTimeChannel);
}

/** Collect keys before removing any, because removal shifts localStorage indexes. */
function outboxKeys(storage: Storage): string[] {
  return Array.from({ length: storage.length }, (_, index) => storage.key(index)).filter(
    (key): key is string => Boolean(key?.startsWith(outboxPrefix)),
  );
}

/** Discard malformed entries rather than retrying them forever. */
function readEntry(storage: Storage, key: string): OutboxEntry | undefined {
  return readJson(key, isOutboxEntry, storage);
}

/** Whether a saved value has a review and a segment with an end time. */
function isOutboxEntry(value: unknown): value is OutboxEntry {
  return (
    isJsonObject(value) &&
    typeof value.review === "object" &&
    isJsonObject(value.segment) &&
    typeof value.segment.endedAt === "number"
  );
}
