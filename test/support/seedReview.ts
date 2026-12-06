import type { Database } from "bun:sqlite";
import type { ReviewMetadata } from "../../src/server/reviews/reviewStore";

/**
 * Write a review's rows directly, so a test can start from saved history without running the linking it covers.
 *
 * Production code never writes a whole review at once. It records commits, heads, and receipts as it
 * observes them. This replaces each collection's membership, as `queryReviewMetadata` reads it back.
 */
export function seedReview(db: Database, review: ReviewMetadata): void {
  db.query(`INSERT INTO reviews (id,pr,local_working_copy,local_bookmark,closed,discussion_version) VALUES (?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET pr=excluded.pr,local_working_copy=excluded.local_working_copy,
    local_bookmark=excluded.local_bookmark,closed=excluded.closed,discussion_version=excluded.discussion_version`).run(
    review.id,
    review.pr ?? null,
    review.local?.workingCopy ?? null,
    review.local?.bookmark ?? null,
    Number(review.closed),
    review.discussionVersion ?? 0,
  );

  // One row per commit records its position in each history; NULL means that history never saw it.
  const commits = new Set([
    ...review.commits,
    ...(review.bookmarkTips ?? []),
    ...(review.prHeads ?? []),
  ]);
  db.query("DELETE FROM review_commits WHERE review_id=?").run(review.id);
  for (const sha of commits)
    db.query(
      "INSERT INTO review_commits (review_id,commit_sha,commit_position,bookmark_tip_position,pr_head_position) VALUES (?,?,?,?,?)",
    ).run(
      review.id,
      sha,
      position(review.commits, sha),
      position(review.bookmarkTips ?? [], sha),
      position(review.prHeads ?? [], sha),
    );

  // Changes and read receipts keep their order through a position column.
  seedKeys(db, "review_changes", "change_id", review.id, review.changes);
  seedKeys(db, "review_comment_reads", "receipt_key", review.id, review.commentReads ?? []);
}

/** Replace one ordered key collection, such as a review's change IDs. */
function seedKeys(
  db: Database,
  table: "review_changes" | "review_comment_reads",
  column: "change_id" | "receipt_key",
  review: string,
  keys: string[],
): void {
  db.query(`DELETE FROM ${table} WHERE review_id=?`).run(review);
  for (const [index, key] of [...new Set(keys)].entries())
    db.query(`INSERT INTO ${table} (review_id,${column},position) VALUES (?,?,?)`).run(
      review,
      key,
      index,
    );
}

/** A SHA's index in one history, or null when that history never saw it. */
function position(values: string[], value: string): number | null {
  const index = values.indexOf(value);
  return index < 0 ? null : index;
}
