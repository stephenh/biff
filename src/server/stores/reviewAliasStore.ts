import type { Database } from "bun:sqlite";
import type { ReviewId } from "../../shared/reviews/reviews";

/** Give a new review its first alias. A conflict must roll back creation of the review. */
export function insertReviewAlias(db: Database, alias: string, id: ReviewId): void {
  db.query("INSERT INTO review_aliases (alias,review_id) VALUES (?,?)").run(alias, id);
}

/** Keep the existing alias when an agent refreshes its session. */
export function insertReviewAliasIfMissing(db: Database, alias: string, id: ReviewId): void {
  db.query("INSERT OR IGNORE INTO review_aliases (alias,review_id) VALUES (?,?)").run(alias, id);
}

/** Insert aliases for the merged review and redirect the original aliases to it. */
export function storeMergedReviewAliases(db: Database, from: ReviewId, to: ReviewId): void {
  // An agent session moves to `to` with its review, and the browser names that review by the session's
  // working copy. I.e. `jj/laptop/<from>` keeps working, and `jj/laptop/<to>` must work too.
  db.query(`INSERT OR IGNORE INTO review_aliases (alias,review_id)
    SELECT replace(alias,?1,?2),?2 FROM review_aliases WHERE review_id=?1 AND alias LIKE 'jj/%/'||?1`).run(
    from,
    to,
  );
  db.query("UPDATE review_aliases SET review_id=? WHERE review_id=?").run(to, from);
}
