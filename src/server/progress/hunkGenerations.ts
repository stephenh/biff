import { perStorage, type Storage } from "../database/storage";
import type { ReviewId } from "../../shared/reviews/reviews";

/**
 * A number Biff takes before it reads a review's diff, which marks that read as the latest one.
 *
 * Before saving the read's hunks or follow-ups, Biff checks the number is still current. So a read
 * that finishes after a newer one started, or after the review merged, saves nothing.
 */
export interface HunkGeneration {
  review: ReviewId;
  source: "local" | "pr";
  version: number;
}
/** All domain operations on a database share the same fetch generations. */
const versionsFor = perStorage(() => new Map<string, number>());

/**
 * Take the next generation before reading a diff, or right after confirming that a downloaded diff is
 * current. A later read, follow-up flag or merge makes it stale.
 */
export function beginHunkGeneration(
  storage: Storage,
  review: ReviewId,
  source: "local" | "pr",
): HunkGeneration {
  const versions = versionsFor(storage);
  const key = `${review}:${source}`;
  const version = (versions.get(key) ?? 0) + 1;
  versions.set(key, version);
  return { review, source, version };
}

/** Whether `token` is still the latest generation for its review and source. */
export function isCurrentHunkGeneration(
  storage: Storage,
  review: ReviewId,
  source: "local" | "pr",
  token: HunkGeneration,
): boolean {
  return (
    token.review === review &&
    token.source === source &&
    versionsFor(storage).get(`${review}:${source}`) === token.version
  );
}

/**
 * Make every started read of the review stale, such as after a follow-up flag or a merge.
 *
 * Generations live only in memory; after a restart, the saved comparison heads take over.
 */
export function invalidateHunkGenerations(storage: Storage, review: ReviewId): void {
  const versions = versionsFor(storage);
  for (const source of ["local", "pr"]) {
    const key = `${review}:${source}`;
    versions.set(key, (versions.get(key) ?? 0) + 1);
  }
}
