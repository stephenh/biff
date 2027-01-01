import type { Database } from "bun:sqlite";
import type { ReviewIdentity, ReviewId } from "../../shared/reviews/reviews";
import { queryReviewCommits } from "./reviewCommitStore";
import { queryReviewChanges } from "./reviewChangeStore";
import { queryCommentReads } from "./reviewCommentReadStore";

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
  return {
    ...storedReview(row),
    discussionVersion: row.discussion_version,
    ...queryReviewCommits(db, id),
    changes: queryReviewChanges(db, id),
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

/** Create a review in the same transaction as its first alias. */
export function insertReview(db: Database, id: ReviewId): void {
  db.query("INSERT INTO reviews (id) VALUES (?)").run(id);
}

/** Detach the old review when a bookmark starts a new review. */
export function updateReviewBookmarkCleared(db: Database, id: ReviewId): void {
  db.query("UPDATE reviews SET local_working_copy=NULL,local_bookmark=NULL WHERE id=?").run(id);
}

/** Record the working copy and bookmark of the latest local snapshot. */
export function updateReviewBookmark(
  db: Database,
  id: ReviewId,
  workingCopy: string,
  bookmark: string,
): void {
  db.query("UPDATE reviews SET local_working_copy=?,local_bookmark=? WHERE id=?").run(
    workingCopy,
    bookmark,
    id,
  );
}

/** Record the PR and keep the review closed if it ended earlier. */
export function updateReviewPrState(db: Database, id: ReviewId, pr: string, closed: boolean): void {
  db.query("UPDATE reviews SET pr=?,closed=closed OR ? WHERE id=?").run(pr, Number(closed), id);
}

/** The PR a review belongs to, such as `owner/name/12`, or undefined for a local-only review. */
export function queryReviewPr(db: Database, reviewId: ReviewId): string | undefined {
  return (
    db.query<{ pr: string | null }, [string]>("SELECT pr FROM reviews WHERE id=?").get(reviewId)
      ?.pr ?? undefined
  );
}

/** Give a review its PR, unless it already has one. */
export function updateReviewPr(db: Database, reviewId: ReviewId, pr: string): void {
  db.query("UPDATE reviews SET pr=COALESCE(pr,?) WHERE id=?").run(pr, reviewId);
}

/** Mark a review closed, inside the caller's transaction. `closeReview` in `reviews.ts` commits it. */
export function updateReviewClosed(db: Database, reviewId: ReviewId): void {
  db.query("UPDATE reviews SET closed=1 WHERE id=?").run(reviewId);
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

/** Give the local review the PR and advance its discussion version past both reviews. */
export function updateMergedReview(db: Database, from: ReviewId, to: ReviewId): void {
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
}

/** Delete a review whose rows have all moved to another review. */
export function deleteReview(db: Database, reviewId: ReviewId): void {
  db.query("DELETE FROM reviews WHERE id=?").run(reviewId);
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
