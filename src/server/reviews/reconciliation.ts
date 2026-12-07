import { perStorage, type Storage } from "../database/storage";
import type { ReviewId } from "../../shared/types";

export interface HunkReconciliation {
  review: ReviewId;
  source: "local" | "pr";
  version: number;
}
/** All domain operations on a database share the same fetch generations. */
const versionsFor = perStorage(() => new Map<string, number>());

/** Capture a generation before reading a comparison, so a later flag or merge can reject its result. */
export function beginReconciliation(
  storage: Storage,
  review: ReviewId,
  source: "local" | "pr",
): HunkReconciliation {
  const versions = versionsFor(storage);
  const key = `${review}:${source}`;
  const version = (versions.get(key) ?? 0) + 1;
  versions.set(key, version);
  return { review, source, version };
}

/** Newer user actions and identity merges supersede earlier network responses. */
export function currentReconciliation(
  storage: Storage,
  review: ReviewId,
  source: "local" | "pr",
  token: HunkReconciliation,
): boolean {
  return (
    token.review === review &&
    token.source === source &&
    versionsFor(storage).get(`${review}:${source}`) === token.version
  );
}

/** In-flight generations are ephemeral; durable comparison heads handle restart recovery. */
export function invalidateReconciliations(storage: Storage, review: ReviewId): void {
  const versions = versionsFor(storage);
  for (const source of ["local", "pr"]) {
    const key = `${review}:${source}`;
    versions.set(key, (versions.get(key) ?? 0) + 1);
  }
}
