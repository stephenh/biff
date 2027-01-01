import type { Database } from "bun:sqlite";
import type { ReviewId } from "../../shared/reviews/reviews";

interface ReviewCommitRow {
  id: number;
  commit_sha: string;
  commit_position: number | null;
  bookmark_tip_position: number | null;
  pr_head_position: number | null;
}

/** Reconstruct each history in its original order, including tips outside the selected range. */
export function queryReviewCommits(
  db: Database,
  id: ReviewId,
): { commits: string[]; bookmarkTips: string[]; prHeads: string[] } {
  const commits = db
    .query<ReviewCommitRow, [string]>("SELECT * FROM review_commits WHERE review_id=?")
    .all(id);
  return {
    commits: commitHistory(commits, "commit_position"),
    bookmarkTips: commitHistory(commits, "bookmark_tip_position"),
    prHeads: commitHistory(commits, "pr_head_position"),
  };
}

/** Whether the review has seen this commit in a snapshot. */
export function queryHasSnapshotCommit(
  db: Database,
  reviewId: ReviewId,
  commitId: string,
): boolean {
  return Boolean(
    db
      .query(
        "SELECT id FROM review_commits WHERE review_id=? AND commit_sha=? AND commit_position IS NOT NULL",
      )
      .get(reviewId, commitId),
  );
}

/** Move commits to the merged review. Update shared commits with missing roles and delete duplicate rows. */
export function storeMergedReviewCommits(db: Database, from: ReviewId, to: ReviewId): void {
  const offsets = db
    .query<
      { commits: number; tips: number; heads: number },
      [string]
    >(`SELECT COALESCE(max(commit_position)+1,0) AS commits,
    COALESCE(max(bookmark_tip_position)+1,0) AS tips,COALESCE(max(pr_head_position)+1,0) AS heads FROM review_commits WHERE review_id=?`)
    .get(to)!;
  // `offsets` holds one past `to`'s highest position in each role, or 0 when `to`
  // has none. Adding it puts `from`'s history after `to`'s. I.e. if `to` has commit
  // positions 0–4 and `from` has 0–2, `from`'s become 5–7. The aggregate always
  // returns one row, so the `!` is safe.
  for (const row of db
    .query<ReviewCommitRow, [string]>("SELECT * FROM review_commits WHERE review_id=?")
    .all(from)) {
    const target = db
      .query<{ id: number }, [string, string]>(
        "SELECT id FROM review_commits WHERE review_id=? AND commit_sha=?",
      )
      .get(to, row.commit_sha);
    const positions = [
      row.commit_position === null ? null : row.commit_position + offsets.commits,
      row.bookmark_tip_position === null ? null : row.bookmark_tip_position + offsets.tips,
      row.pr_head_position === null ? null : row.pr_head_position + offsets.heads,
    ];
    // `to` already has this SHA: fill only the roles it lacks, since COALESCE
    // keeps `to`'s own values. Then drop `from`'s copy.
    // Otherwise move `from`'s row to `to` with the shifted positions.
    if (target) {
      db.query(`UPDATE review_commits SET commit_position=COALESCE(commit_position,?),bookmark_tip_position=COALESCE(bookmark_tip_position,?),
        pr_head_position=COALESCE(pr_head_position,?) WHERE id=?`).run(...positions, target.id);
      db.query("DELETE FROM review_commits WHERE id=?").run(row.id);
    } else
      db.query(
        "UPDATE review_commits SET review_id=?,commit_position=?,bookmark_tip_position=?,pr_head_position=? WHERE id=?",
      ).run(to, ...positions, row.id);
  }
}

/** Record commits in one role, such as PR heads. Each commit's row keeps its ID and other roles. */
export function upsertReviewCommits(
  db: Database,
  review: ReviewId,
  role: "commit_position" | "bookmark_tip_position" | "pr_head_position",
  commits: string[],
): void {
  // A new commit gets the next position in this role: one past the review's highest,
  // or 0 for the first. A commit the review already has keeps any position it holds
  // in this role. I.e. recording head C after heads A and B (positions 0 and 1)
  // gives C position 2.
  for (const sha of commits)
    db.query(`INSERT INTO review_commits (review_id,commit_sha,${role})
    SELECT ?,?,COALESCE(max(${role})+1,0) FROM review_commits WHERE review_id=?
    ON CONFLICT(review_id,commit_sha) DO UPDATE SET ${role}=COALESCE(review_commits.${role},excluded.${role})`).run(
      review,
      sha,
      review,
    );
}

/**
 * The commits that hold one role, such as bookmark tip, in the order Biff recorded them.
 *
 * Each role has its own position column, because a commit can hold one role without another. I.e. a
 * bookmark tip can sit outside the selected range of commits.
 */
function commitHistory(
  rows: ReviewCommitRow[],
  column: "commit_position" | "bookmark_tip_position" | "pr_head_position",
): string[] {
  return rows
    .filter((row) => row[column] !== null)
    .sort((a, b) => a[column]! - b[column]!)
    .map((row) => row.commit_sha);
}
