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

/**
 * Start a comparison on the replacement review as soon as GitHub confirms the PR closed.
 * A newer read may still be waiting for GitHub. If it fails, this comparison stays usable.
 */
export function beginReplacementGeneration(
  storage: Storage,
  review: ReviewId,
  previous: HunkGeneration,
): HunkGeneration {
  const token = beginHunkGeneration(storage, review, "local");
  // Remember which comparison the pending read can replace. Opening the bookmark again
  // advances the replacement's generation, so the pending read must leave that newer edit alone.
  if (!isCurrentHunkGeneration(storage, previous.review, "local", previous))
    versionsFor(storage).set(`${previous.review}:replacement:${review}`, token.version);
  return token;
}

/** Can this read still update the replacement after another request discovered the closure first? */
export function canContinueLocalRead(
  storage: Storage,
  review: ReviewId,
  previous: HunkGeneration,
): boolean {
  const version = versionsFor(storage).get(`${previous.review}:replacement:${review}`);
  return (
    version !== undefined &&
    isCurrentHunkGeneration(storage, previous.review, "local", previous) &&
    isCurrentHunkGeneration(storage, review, "local", { review, source: "local", version })
  );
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
