import type { Database } from "bun:sqlite";
import { ensureReview, type ReviewId } from "../../server/reviewStore";

/**
 * The lifetime an alias names, created on first use, as a procedure's `ensureReviewId` would.
 *
 * I.e. `reviewIdFor(storage, "example/project/12")` is that PR's `reviews.id`.
 */
export function reviewIdFor(target: { db: Database } | Database, alias: string): ReviewId {
  const db = "db" in target ? target.db : target;
  return db.transaction(() => ensureReview(db, alias))().id;
}
