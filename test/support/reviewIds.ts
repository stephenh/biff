import type { Database } from "bun:sqlite";
import { insertReviewIfMissing } from "../../src/server/reviews/reviewStore";
import type { ReviewId } from "../../src/shared/reviews/reviews";
import { newReviewId } from "../../src/server/reviews/reviews";

/**
 * The review an alias names, created on first use, as a procedure's `findOrCreateReviewId` would.
 *
 * I.e. `reviewIdFor(storage, "example/project/12")` is that PR's `reviews.id`.
 */
export function reviewIdFor(target: { db: Database } | Database, alias: string): ReviewId {
  const db = "db" in target ? target.db : target;
  return db.transaction(() => insertReviewIfMissing(db, alias, newReviewId()))().id;
}
