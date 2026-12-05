import type { Database } from "bun:sqlite";
import {
  findOrCreateReviewInTransaction,
  type ReviewId,
} from "../../src/server/reviews/reviewStore";

/**
 * The review an alias names, created on first use, as a procedure's `findOrCreateReviewId` would.
 *
 * I.e. `reviewIdFor(storage, "example/project/12")` is that PR's `reviews.id`.
 */
export function reviewIdFor(target: { db: Database } | Database, alias: string): ReviewId {
  const db = "db" in target ? target.db : target;
  return db.transaction(() => findOrCreateReviewInTransaction(db, alias))().id;
}
