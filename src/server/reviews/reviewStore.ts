import type { Database } from "bun:sqlite";
import type { ReviewIdentity, ReviewId } from "../../shared/reviews/reviews";
import type { LocalSnapshot } from "../../shared/workingCopies/workingCopies";
import { reviewAlias } from "../../shared/reviewAlias";
import { queryCommentReads } from "../discussions/commentReadStore";

export interface ReviewMetadata extends ReviewIdentity {
  id: ReviewId;
  commits: string[];
  changes: string[];
  bookmarkTips?: string[];
  prHeads?: string[];
  discussionVersion?: number;
  commentReads?: string[];
}
interface ReviewRow {
  id: ReviewId;
  pr: string | null;
  local_working_copy: string | null;
  local_bookmark: string | null;
  closed: number;
  discussion_version: number;
}
interface CommitRow {
  commit_sha: string;
  commit_position: number | null;
  bookmark_tip_position: number | null;
  pr_head_position: number | null;
}

/** A logical review whose `id` is a ReviewId. */
export type StoredReview = ReviewIdentity & { id: ReviewId };

/** The head and base that the last PR reconciliation recorded. */
export interface ReconciledCursors {
  prHead: string | null;
  prBase: string | null;
}

/**
 * A review's discussion version, which clients compare to skip stale snapshots, and its
 * `humanChangeVersion`: the discussion version at the reader's last change.
 */
export interface DiscussionVersion {
  version: number;
  humanChangeVersion: number;
}

/** A local review and a PR review that share an exact commit, so they may be one review. */
export interface LinkCandidate {
  local: ReviewId;
  remote: ReviewId;
}

/** Reconstruct history in its original order, including tips outside the selected commit range. */
export function queryReviewMetadata(db: Database, id: ReviewId): ReviewMetadata {
  const row = db.query<ReviewRow, [string]>("SELECT * FROM reviews WHERE id=?").get(id)!;
  const commits = db
    .query<CommitRow, [string]>("SELECT * FROM review_commits WHERE review_id=?")
    .all(id);
  return {
    ...storedReview(row),
    discussionVersion: row.discussion_version,
    commits: commitHistory(commits, "commit_position"),
    bookmarkTips: commitHistory(commits, "bookmark_tip_position"),
    prHeads: commitHistory(commits, "pr_head_position"),
    changes: db
      .query<{ change_id: string }, [string]>(
        "SELECT change_id FROM review_changes WHERE review_id=? ORDER BY position",
      )
      .all(id)
      .map((entry) => entry.change_id),
    commentReads: queryCommentReads(db, id),
  };
}

/** The review an alias names, such as `owner/name/12`. Reads of absent aliases do not allocate rows. */
export function queryReviewByAlias(db: Database, alias: string): StoredReview | undefined {
  const row = db
    .query<ReviewRow, [string]>(
      "SELECT reviews.* FROM review_aliases JOIN reviews ON reviews.id=review_aliases.review_id WHERE alias=?",
    )
    .get(alias);
  return row ? storedReview(row) : undefined;
}

/** A review by its ID, if it still exists; linking a PR deletes the PR's review. */
export function queryReviewById(db: Database, id: ReviewId): StoredReview | undefined {
  const row = db.query<ReviewRow, [string]>("SELECT * FROM reviews WHERE id=?").get(id);
  return row ? storedReview(row) : undefined;
}

/**
 * The review an alias names, inserting the review and its alias if there isn't one.
 *
 * Call it only inside a transaction. Inserting writes two rows, the review and its alias. If the
 * second insert fails, the caller's transaction rolls back the first, so no review lacks an alias.
 * `id` is the new review's ID, from `newReviewId`; an existing review keeps its own. Code outside a
 * transaction calls `findOrCreateReview` in `reviews.ts`, which also waits behind other review
 * writes and commits.
 */
export function insertReviewIfMissing(db: Database, alias: string, id: string): StoredReview {
  const existing = queryReviewByAlias(db, alias);
  if (existing) return existing;
  db.query("INSERT INTO reviews (id) VALUES (?)").run(id);
  db.query("INSERT INTO review_aliases (alias,review_id) VALUES (?,?)").run(alias, id);
  return { id: id as ReviewId, closed: false };
}

/** The PR a review belongs to, such as `owner/name/12`, or undefined for a local-only review. */
export function queryReviewPr(db: Database, reviewId: ReviewId): string | undefined {
  return (
    db.query<{ pr: string | null }, [string]>("SELECT pr FROM reviews WHERE id=?").get(reviewId)
      ?.pr ?? undefined
  );
}

/**
 * Find or create the review a bookmark snapshot belongs to, and record its commits and changes.
 *
 * A JJ review follows its changes and commits, and a Git review follows its branch. Old snapshot
 * aliases keep working. In JJ, reusing a bookmark name doesn't keep the review. The bookmark gets a
 * new review, with ID `newId`, when its changes and commits share nothing with the old ones, or
 * when the old review has ended. Linking to a PR happens afterwards, in `findOrCreateLocalReview`.
 *
 * It clears the old review's bookmark when the bookmark moves to a new review, inserts the new
 * review and its alias, and upserts the bookmark's `local_reviews` row. Then it upserts the
 * snapshot's commits, inserts its changes, and updates the review's bookmark.
 */
export function storeLocalSnapshot(
  db: Database,
  snapshot: LocalSnapshot,
  fresh: boolean,
  newId: ReviewId,
): ReviewId {
  const workingCopyBookmark = JSON.stringify([snapshot.workingCopy.id, snapshot.bookmark || ""]);
  const previous = db
    .query<{ review_id: ReviewId }, [string]>(
      "SELECT review_id FROM local_reviews WHERE working_copy_bookmark=?",
    )
    .get(workingCopyBookmark);
  let review = previous ? queryReviewMetadata(db, previous.review_id) : undefined;
  const commits = snapshot.revisions.map((revision) => revision.commit_id);
  const changes = snapshot.revisions.map((revision) => revision.change_id);
  // A Git branch has no JJ change identity. Its review lasts until explicitly reset or closed.
  const unrelated =
    snapshot.workingCopy.vcs !== "git" &&
    review &&
    changes.length > 0 &&
    review.changes.length > 0 &&
    !changes.some((id) => review!.changes.includes(id)) &&
    !commits.some((id) => review!.commits.includes(id));
  if (!review || fresh || review.closed || unrelated) {
    if (review)
      db.query("UPDATE reviews SET local_working_copy=NULL,local_bookmark=NULL WHERE id=?").run(
        review.id,
      );
    // Keep the historical local alias prefix for both backends so existing aliases stay valid.
    review = {
      ...insertReviewIfMissing(
        db,
        reviewAlias({ workingCopy: snapshot.workingCopy.id, id: newId }),
        newId,
      ),
      commits: [],
      changes: [],
    };
    db.query(
      "INSERT INTO local_reviews (working_copy_bookmark,review_id) VALUES (?,?) ON CONFLICT(working_copy_bookmark) DO UPDATE SET review_id=excluded.review_id",
    ).run(workingCopyBookmark, newId);
  }
  addCommits(db, review.id, "commit_position", commits);
  // A named bookmark identifies the PR even if an agent edited @ above it.
  // For unbookmarked JJ work, the author can push either @ or its parent when @ is empty.
  const tips = [(snapshot.bookmarkTip ?? snapshot.tip ?? snapshot.selected).commit_id];
  if (snapshot.emptyWorkingCopyParent) tips.push(snapshot.emptyWorkingCopyParent);
  addCommits(db, review.id, "bookmark_tip_position", tips);
  for (const change of changes)
    db.query(`INSERT INTO review_changes (review_id,change_id,position)
      SELECT ?,?,COALESCE(max(position)+1,0) FROM review_changes WHERE review_id=? ON CONFLICT(review_id,change_id) DO NOTHING`).run(
      review.id,
      change,
      review.id,
    );
  db.query("UPDATE reviews SET local_working_copy=?,local_bookmark=? WHERE id=?").run(
    snapshot.workingCopy.id,
    snapshot.bookmark || "",
    review.id,
  );
  return review.id;
}

/**
 * Record a PR's commits, and its head when known, on the PR's review.
 *
 * It inserts the review and its alias when they're missing, with ID `newId`, updates the review's
 * PR and closed flag, and upserts the commits.
 */
export function storePullRequest(
  db: Database,
  pr: string,
  newId: ReviewId,
  commits: string[],
  closed: boolean,
  head?: string,
): void {
  const review = insertReviewIfMissing(db, pr, newId);
  db.query("UPDATE reviews SET pr=?,closed=closed OR ? WHERE id=?").run(
    pr,
    Number(closed),
    review.id,
  );
  addCommits(db, review.id, "commit_position", commits);
  if (head) addCommits(db, review.id, "pr_head_position", [head]);
}

/**
 * Name an agent session's review like any local review, and record the session's commit.
 *
 * It inserts the review and its alias when they're missing, then upserts the commit.
 */
export function storeCommitReview(
  db: Database,
  workingCopy: string,
  commitId: string,
  id: ReviewId,
): void {
  const alias = reviewAlias({ workingCopy, id });
  // A PR's review can exist without an alias for this working copy, so add only the alias.
  if (queryReviewById(db, id))
    db.query("INSERT OR IGNORE INTO review_aliases (alias,review_id) VALUES (?,?)").run(alias, id);
  else insertReviewIfMissing(db, alias, id);
  addCommits(db, id, "commit_position", [commitId]);
}

/** Give a review its PR, unless it already has one. */
export function updateReviewPr(db: Database, reviewId: ReviewId, pr: string): void {
  db.query("UPDATE reviews SET pr=COALESCE(pr,?) WHERE id=?").run(pr, reviewId);
}

/** Mark a review closed, inside the caller's transaction. `closeReview` in `reviews.ts` commits it. */
export function updateReviewClosed(db: Database, reviewId: ReviewId): void {
  db.query("UPDATE reviews SET closed=1 WHERE id=?").run(reviewId);
}

/** Whether the review an alias names has seen this commit in a snapshot. */
export function queryHasSnapshotCommit(db: Database, alias: string, commitId: string): boolean {
  return Boolean(
    db
      .query(
        "SELECT id FROM review_commits WHERE review_id=? AND commit_sha=? AND commit_position IS NOT NULL",
      )
      .get(queryReviewByAlias(db, alias)?.id ?? "", commitId),
  );
}

/** The review's discussion version and `humanChangeVersion`, or undefined before it exists. */
export function queryDiscussionVersion(
  db: Database,
  reviewId: ReviewId,
): DiscussionVersion | undefined {
  const row = db
    .query<{ discussion_version: number; human_change_version: number }, [string]>(
      "SELECT discussion_version,human_change_version FROM reviews WHERE id=?",
    )
    .get(reviewId);
  return row
    ? { version: row.discussion_version, humanChangeVersion: row.human_change_version }
    : undefined;
}

/**
 * Move the discussion version past every snapshot clients hold, and save `humanChangeVersion` when
 * given.
 */
export function updateDiscussionVersion(
  db: Database,
  reviewId: ReviewId,
  humanChangeVersion?: number,
): void {
  if (humanChangeVersion === undefined)
    db.query("UPDATE reviews SET discussion_version=discussion_version+1 WHERE id=?").run(reviewId);
  else
    db.query(
      "UPDATE reviews SET discussion_version=discussion_version+1,human_change_version=? WHERE id=?",
    ).run(humanChangeVersion, reviewId);
}

/** The PR head and base the last reconciliation recorded, or undefined when the review doesn't exist. */
export function queryReconciledCursors(
  db: Database,
  reviewId: ReviewId,
): ReconciledCursors | undefined {
  const row = db
    .query<{ pr_reconciled_head: string | null; pr_reconciled_base: string | null }, [string]>(
      "SELECT pr_reconciled_head,pr_reconciled_base FROM reviews WHERE id=?",
    )
    .get(reviewId);
  return row ? { prHead: row.pr_reconciled_head, prBase: row.pr_reconciled_base } : undefined;
}

/**
 * Whether Biff saw `head` as a PR head before the head of the last PR comparison.
 *
 * Heads are ordered by when Biff first recorded them. I.e. with heads A, B and C recorded in
 * that order and the last comparison at B, A is older, while B and C are not. A head Biff never
 * recorded is not older, and neither is any head before the first comparison.
 */
export function queryOlderThanReconciledHead(
  db: Database,
  reviewId: ReviewId,
  head: string,
): boolean {
  return Boolean(
    db
      .query(
        `SELECT 1 FROM reviews r
        JOIN review_commits reconciled ON reconciled.review_id=r.id AND reconciled.commit_sha=r.pr_reconciled_head
        JOIN review_commits seen ON seen.review_id=r.id AND seen.commit_sha=?
        WHERE r.id=? AND seen.pr_head_position < reconciled.pr_head_position`,
      )
      .get(head, reviewId),
  );
}

/** Record the head a reconciliation ran at. A PR run also records its base, or clears it when it has none. */
export function updateReconciledHead(
  db: Database,
  reviewId: ReviewId,
  source: "local" | "pr",
  head: string,
  base?: string,
): void {
  if (source === "local")
    db.query("UPDATE reviews SET local_reconciled_head=? WHERE id=?").run(head, reviewId);
  else
    db.query("UPDATE reviews SET pr_reconciled_head=?,pr_reconciled_base=? WHERE id=?").run(
      head,
      base ?? null,
      reviewId,
    );
}

/** Forget both reconciled heads, so the next reconciliation of each source runs again. */
export function updateReconciledHeadsCleared(db: Database, reviewId: ReviewId): void {
  db.query("UPDATE reviews SET local_reconciled_head=NULL,pr_reconciled_head=NULL WHERE id=?").run(
    reviewId,
  );
}

/**
 * Find local and PR reviews that share an exact commit and may be one review.
 *
 * A PR with JJ change history was previously linked. Detaching its bookmark must not rediscover it
 * as an unrelated remote review. The query reads commits and reviews only, never discussions.
 */
export function queryLinkCandidates(db: Database): LinkCandidate[] {
  // Each pair joins a remote review `r` to a local review `l`:
  // - `r` has a PR, no working copy, is open, and has no JJ changes.
  // - `rh` is one of `r`'s PR heads; `lh` is a recorded tip of `l` with the same SHA.
  // - `l` has a working copy, no PR yet, and is open.
  return db
    .query<LinkCandidate, []>(`SELECT DISTINCT l.id AS local,r.id AS remote
    FROM reviews r JOIN review_commits rh ON rh.review_id=r.id AND rh.pr_head_position IS NOT NULL
    JOIN review_commits lh ON lh.bookmark_tip_position IS NOT NULL AND lh.commit_sha=rh.commit_sha
    JOIN reviews l ON l.id=lh.review_id
    WHERE r.pr IS NOT NULL AND r.local_working_copy IS NULL AND r.closed=0
      AND NOT EXISTS (SELECT 1 FROM review_changes WHERE review_id=r.id)
      AND l.local_working_copy IS NOT NULL AND l.pr IS NULL AND l.closed=0`)
    .all();
}

/**
 * Move `from`'s PR, discussion version, commits, aliases and local bookmarks onto `to`.
 *
 * It updates `to`'s PR and versions from `from`, and updates `from`'s commits to belong to `to`.
 * When both reviews have the same commit, it updates `to`'s row and deletes `from`'s instead. Then
 * it updates `from`'s aliases and local bookmarks to point at `to`. Moved rows keep their IDs. It
 * also inserts an alias with `to`'s ID for each working copy that had one with `from`'s.
 * `reviewMerge.ts` moves the other stores' rows, then deletes `from` with `deleteReview`.
 */
export function storeMergedReview(db: Database, from: ReviewId, to: ReviewId): void {
  // `to` takes over `from`'s PR. Its discussion version moves past both reviews'
  // versions, so clients reload the merged discussion. I.e. versions 3 and 7 become 8.
  // `human_change_version` keeps the later of the two reviews' versions.
  db.query(`UPDATE reviews SET pr=(SELECT pr FROM reviews WHERE id=?),
    discussion_version=max(discussion_version,(SELECT discussion_version FROM reviews WHERE id=?))+1,
    human_change_version=max(human_change_version,(SELECT human_change_version FROM reviews WHERE id=?)) WHERE id=?`).run(
    from,
    from,
    from,
    to,
  );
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
    .query<CommitRow & { id: number }, [string]>("SELECT * FROM review_commits WHERE review_id=?")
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
  // An agent session moves to `to` with its review, and the browser names that review by the session's
  // working copy. I.e. `jj/laptop/<from>` keeps working, and `jj/laptop/<to>` must work too.
  db.query(`INSERT OR IGNORE INTO review_aliases (alias,review_id)
    SELECT replace(alias,?1,?2),?2 FROM review_aliases WHERE review_id=?1 AND alias LIKE 'jj/%/'||?1`).run(
    from,
    to,
  );
  db.query("UPDATE review_aliases SET review_id=? WHERE review_id=?").run(to, from);
  db.query("UPDATE local_reviews SET review_id=? WHERE review_id=?").run(to, from);
}

/** Delete a review whose rows have all moved to another review. */
export function deleteReview(db: Database, reviewId: ReviewId): void {
  db.query("DELETE FROM reviews WHERE id=?").run(reviewId);
}

/** Record commits in one role, such as PR heads. Each commit's row keeps its ID and other roles. */
function addCommits(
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
  rows: CommitRow[],
  column: "commit_position" | "bookmark_tip_position" | "pr_head_position",
): string[] {
  return rows
    .filter((row) => row[column] !== null)
    .sort((a, b) => a[column]! - b[column]!)
    .map((row) => row.commit_sha);
}

/** The identity fields every review lookup returns. */
function storedReview(row: ReviewRow): StoredReview {
  return {
    id: row.id,
    closed: Boolean(row.closed),
    ...(row.pr === null ? {} : { pr: row.pr }),
    ...(row.local_working_copy === null
      ? {}
      : { local: { workingCopy: row.local_working_copy, bookmark: row.local_bookmark! } }),
  };
}
