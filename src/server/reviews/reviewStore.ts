import type { Database } from "bun:sqlite";
import type { ReviewIdentity } from "../../shared/progress/hunkProgress";
import { createHash } from "node:crypto";
import type { LocalReview } from "../../shared/types";
import type { Storage } from "../database/storage";
import { mergeLogicalHunks } from "../progress/logicalHunks";
import { invalidateReconciliations } from "./reconciliation";
import { reviewAlias } from "../../shared/reviewAlias";
import type { PullEvent } from "../../shared/inbox/inbox";
import { commentReadKey, isAutoReadAuthor } from "../../shared/discussions/commentActivity";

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
  local_workspace: string | null;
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
/**
 * A `reviews.id`: one logical review, which procedures look up once from the alias a request names.
 *
 * Branded so a caller cannot pass an alias such as `owner/name/12` where an ID belongs.
 */
export type ReviewId = string & { readonly reviewId: unique symbol };

/** A logical review whose `id` is a ReviewId. */
export type StoredReview = ReviewIdentity & { id: ReviewId };

/** Read a review's identity, linking evidence, and read receipts inside the caller's transaction. */
export class ReviewStore {
  constructor(private db: Database) {}

  /** Reconstruct history in its original order, including tips outside the selected commit range. */
  get(id: ReviewId): ReviewMetadata {
    const row = this.db.query<ReviewRow, [string]>("SELECT * FROM reviews WHERE id=?").get(id)!;
    const commits = this.db
      .query<CommitRow, [string]>("SELECT * FROM review_commits WHERE review_id=?")
      .all(id);
    return {
      ...storedReview(row),
      discussionVersion: row.discussion_version,
      commits: commitHistory(commits, "commit_position"),
      bookmarkTips: commitHistory(commits, "bookmark_tip_position"),
      prHeads: commitHistory(commits, "pr_head_position"),
      changes: this.db
        .query<{ change_id: string }, [string]>(
          "SELECT change_id FROM review_changes WHERE review_id=? ORDER BY position",
        )
        .all(id)
        .map((entry) => entry.change_id),
      commentReads: this.reads(id),
    };
  }

  /** Receipts remain valid even when their remote message has not been fetched or was deleted. */
  reads(id: ReviewId): string[] {
    return this.db
      .query<{ receipt_key: string }, [string]>(
        "SELECT receipt_key FROM review_comment_reads WHERE review_id=? ORDER BY position",
      )
      .all(id)
      .map((row) => row.receipt_key);
  }
}

/** The review an alias names, such as `owner/name/12`. Reads of absent aliases do not allocate rows. */
export function findReview(db: Database, alias: string): StoredReview | undefined {
  const row = db
    .query<ReviewRow, [string]>(
      "SELECT reviews.* FROM review_aliases JOIN reviews ON reviews.id=review_aliases.review_id WHERE alias=?",
    )
    .get(alias);
  return row ? storedReview(row) : undefined;
}

/** A review by its ID, if it still exists; linking a PR deletes the PR's review. */
export function reviewById(db: Database, id: ReviewId): StoredReview | undefined {
  const row = db.query<ReviewRow, [string]>("SELECT * FROM reviews WHERE id=?").get(id);
  return row ? storedReview(row) : undefined;
}

/**
 * The review an alias names, creating it if there isn't one, inside the caller's transaction.
 *
 * Creating writes two rows, the review and its alias. The caller's transaction makes a failure between
 * the two inserts roll back the review too, rather than leaving a review that no alias names. Callers
 * outside a transaction use `findOrCreateReview`, which also waits behind other review writes.
 */
export function findOrCreateReviewInTransaction(
  db: Database,
  alias: string,
  id?: string,
): StoredReview {
  const existing = findReview(db, alias);
  if (existing) return existing;
  id ??= newReviewId();
  db.query("INSERT INTO reviews (id) VALUES (?)").run(id);
  db.query("INSERT INTO review_aliases (alias,review_id) VALUES (?,?)").run(alias, id);
  return { id: id as ReviewId, closed: false };
}

/** The PR a review belongs to, such as `owner/name/12`, or undefined for a local-only review. */
export function reviewPr(db: Database, reviewId: ReviewId): string | undefined {
  return (
    db.query<{ pr: string | null }, [string]>("SELECT pr FROM reviews WHERE id=?").get(reviewId)
      ?.pr ?? undefined
  );
}

/** Allocate a review ID independently of mutable bookmark names and remote URLs. */
export function newReviewId(): ReviewId {
  return createHash("sha256").update(crypto.randomUUID()).digest("hex") as ReviewId;
}

/** The review an alias names, creating it if there isn't one, after earlier admitted review writes have committed. */
export function findOrCreateReview(storage: Storage, alias: string): Promise<StoredReview> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => findOrCreateReviewInTransaction(storage.db, alias))(),
  );
}

/**
 * The review a bookmark snapshot belongs to, creating it if needed, and record the snapshot's commits and changes.
 *
 * It follows JJ change/commit identities or Git branches while retaining old snapshot aliases.
 *
 * In JJ, a reused bookmark alone is not continuity: disjoint change/commit histories or an ended
 * review create a new review. Only an observed bookmark tip can link to a PR, when its exact commit
 * is a PR head Biff has seen.
 */
export function findOrCreateLocalReview(
  storage: Storage,
  snapshot: LocalReview,
  fresh = false,
): Promise<StoredReview> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => {
      const db = storage.db;
      const workspaceBookmark = JSON.stringify([snapshot.workspace.id, snapshot.bookmark || ""]);
      const previous = db
        .query<{ review_id: ReviewId }, [string]>(
          "SELECT review_id FROM local_reviews WHERE workspace_bookmark=?",
        )
        .get(workspaceBookmark);
      let review = previous ? new ReviewStore(db).get(previous.review_id) : undefined;
      const commits = snapshot.revisions.map((revision) => revision.commit_id);
      const changes = snapshot.revisions.map((revision) => revision.change_id);
      // A Git branch has no JJ change identity. Its review lasts until explicitly reset or closed.
      const unrelated =
        snapshot.workspace.vcs !== "git" &&
        review &&
        changes.length > 0 &&
        review.changes.length > 0 &&
        !changes.some((id) => review!.changes.includes(id)) &&
        !commits.some((id) => review!.commits.includes(id));
      if (!review || fresh || review.closed || unrelated) {
        if (review)
          db.query("UPDATE reviews SET local_workspace=NULL,local_bookmark=NULL WHERE id=?").run(
            review.id,
          );
        const id = newReviewId();
        // Keep the historical local alias prefix for both backends so existing aliases stay valid.
        review = {
          ...findOrCreateReviewInTransaction(
            db,
            reviewAlias({ workspace: snapshot.workspace.id, id }),
            id,
          ),
          commits: [],
          changes: [],
        };
        db.query(
          "INSERT INTO local_reviews (workspace_bookmark,review_id) VALUES (?,?) ON CONFLICT(workspace_bookmark) DO UPDATE SET review_id=excluded.review_id",
        ).run(workspaceBookmark, id);
      }
      addCommits(db, review.id, "commit_position", commits);
      // Range commits are not evidence of a bookmark tip, including unbookmarked agent extensions.
      addCommits(db, review.id, "bookmark_tip_position", [
        (snapshot.bookmarkTip ?? snapshot.tip ?? snapshot.selected).commit_id,
      ]);
      for (const change of changes)
        db.query(`INSERT INTO review_changes (review_id,change_id,position)
      SELECT ?,?,COALESCE(max(position)+1,0) FROM review_changes WHERE review_id=? ON CONFLICT(review_id,change_id) DO NOTHING`).run(
          review.id,
          change,
          review.id,
        );
      db.query("UPDATE reviews SET local_workspace=?,local_bookmark=? WHERE id=?").run(
        snapshot.workspace.id,
        snapshot.bookmark || "",
        review.id,
      );
      discoverLinks(storage);
      return reviewById(db, review.id)!;
    })(),
  );
}

/** Record PR history and redirect aliases atomically when an exact, unambiguous local match exists. */
export function recordPullRequest(
  storage: Storage,
  pr: string,
  commits: string[],
  closed = false,
  head?: string,
): Promise<StoredReview> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => {
      const db = storage.db;
      const review = findOrCreateReviewInTransaction(db, pr);
      db.query("UPDATE reviews SET pr=?,closed=closed OR ? WHERE id=?").run(
        pr,
        Number(closed),
        review.id,
      );
      addCommits(db, review.id, "commit_position", commits);
      if (head) addCommits(db, review.id, "pr_head_position", [head]);
      discoverLinks(storage);
      return findReview(db, pr)!;
    })(),
  );
}

/**
 * The review of a single commit, which an agent session on that commit keeps as its own.
 *
 * A bookmark's review comes from `findOrCreateLocalReview`; a single commit has none. Naming it like any local
 * review lets the browser show its discussion, and recording the commit lets comments on it pass
 * `requireReviewSnapshot`. A refreshed session passes its existing `id` to keep the same review.
 */
export function commitReview(
  storage: Storage,
  workspace: string,
  commitId: string,
  id: ReviewId = newReviewId(),
): Promise<ReviewId> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => {
      findOrCreateReviewInTransaction(storage.db, reviewAlias({ workspace, id }), id);
      addCommits(storage.db, id, "commit_position", [commitId]);
      return id;
    })(),
  );
}

/** Closing a PR ends its review without changing old bookmark snapshot aliases. */
export function closeReview(storage: Storage, reviewId: ReviewId): Promise<void> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => {
      storage.db.query("UPDATE reviews SET closed=1 WHERE id=?").run(reviewId);
    })(),
  );
}

/** Reject comment anchors from snapshots never observed for this review. */
export function requireReviewSnapshot(
  storage: Storage,
  alias: string,
  commitId: string,
): Promise<void> {
  return storage.serialize("review", async () => {
    if (
      !storage.db
        .query(
          "SELECT id FROM review_commits WHERE review_id=? AND commit_sha=? AND commit_position IS NOT NULL",
        )
        .get(findReview(storage.db, alias)?.id ?? "", commitId)
    ) {
      throw new Error("This snapshot does not belong to the review. Refresh before commenting.");
    }
  });
}

/** Add read receipts without rewriting unrelated review metadata or existing receipt identities. */
export function addCommentReads(db: Database, review: ReviewId, keys: string[]): void {
  for (const key of keys)
    db.query(`INSERT INTO review_comment_reads (review_id,receipt_key,position)
    SELECT ?,?,COALESCE(max(position)+1,0) FROM review_comment_reads WHERE review_id=? ON CONFLICT(review_id,receipt_key) DO NOTHING`).run(
      review,
      key,
      review,
    );
}

/**
 * Mark messages read, and return the review's receipts after the write.
 *
 * Receipts name individual messages, so new replies never inherit a thread's read state.
 */
export function markCommentsRead(
  storage: Storage,
  reviewId: ReviewId,
  keys: string[],
): Promise<string[]> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => {
      addCommentReads(storage.db, reviewId, keys);
      return new ReviewStore(storage.db).reads(reviewId);
    })(),
  );
}

/** Read receipts by alias, such as `owner/name/12`. Dashboard reads do not allocate reviews for unseen PRs. */
export function commentReadsByAlias(storage: Storage, alias: string): string[] {
  const review = findReview(storage.db, alias);
  return review ? new ReviewStore(storage.db).reads(review.id) : [];
}

/** Persist automatic acknowledgements through the same receipt store as explicit reads. */
export async function autoReadComments(
  storage: Storage,
  pr: string,
  events: PullEvent[],
): Promise<void> {
  const saved = new Set(commentReadsByAlias(storage, pr));
  const keys = events
    .filter((event) => isAutoReadAuthor(event.actor))
    .map(commentReadKey)
    .filter((key) => !saved.has(key));
  if (keys.length)
    await markCommentsRead(storage, (await findOrCreateReview(storage, pr)).id, keys);
}

/** Append observations without rewriting other commit roles or their synthetic IDs. */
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
 * Match only mutually unique PR heads and bookmark tips before merging any identities.
 *
 * A PR with JJ change history was previously linked. Detaching its bookmark must not rediscover it
 * as an unrelated remote review. Query only linking evidence, never all review discussions.
 */
function discoverLinks(storage: Storage): void {
  const db = storage.db;
  // Each pair joins a remote review `r` to a local review `l`:
  // - `r` has a PR, no workspace, is open, and has no JJ changes.
  // - `rh` is one of `r`'s PR heads; `lh` is a bookmark tip of `l` with the same SHA.
  // - `l` has a workspace, no PR yet, and is open.
  const pairs = db
    .query<{ local: ReviewId; remote: ReviewId }, []>(`SELECT DISTINCT l.id AS local,r.id AS remote
    FROM reviews r JOIN review_commits rh ON rh.review_id=r.id AND rh.pr_head_position IS NOT NULL
    JOIN review_commits lh ON lh.bookmark_tip_position IS NOT NULL AND lh.commit_sha=rh.commit_sha
    JOIN reviews l ON l.id=lh.review_id
    WHERE r.pr IS NOT NULL AND r.local_workspace IS NULL AND r.closed=0
      AND NOT EXISTS (SELECT 1 FROM review_changes WHERE review_id=r.id)
      AND l.local_workspace IS NOT NULL AND l.pr IS NULL AND l.closed=0`)
    .all();
  // Merge only one-to-one matches. If a local review matches two PRs, or a PR
  // matches two local reviews, the evidence is ambiguous and nothing merges.
  for (const pair of pairs) {
    if (
      pairs.filter((other) => other.local === pair.local).length !== 1 ||
      pairs.filter((other) => other.remote === pair.remote).length !== 1
    )
      continue;
    mergeReviews(storage, pair.remote, pair.local);
  }
}

/**
 * Move dependent entities before deleting the PR's review; surviving rows retain their IDs.
 *
 * Only duplicate domain keys collapse. A remote candidate has no JJ changes, so its commit roles,
 * read receipts, draft state, and threads are the children that need transferring.
 */
function mergeReviews(storage: Storage, from: ReviewId, to: ReviewId): void {
  const db = storage.db;
  // `to` takes over `from`'s PR. Its discussion version moves past both reviews'
  // versions, so clients reload the merged discussion. I.e. versions 3 and 7 become 8.
  // `human_sequence` keeps the later of the two reviews' stamps.
  db.query(`UPDATE reviews SET pr=(SELECT pr FROM reviews WHERE id=?),
    discussion_version=max(discussion_version,(SELECT discussion_version FROM reviews WHERE id=?))+1,
    human_sequence=max(human_sequence,(SELECT human_sequence FROM reviews WHERE id=?)) WHERE id=?`).run(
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
  // Read receipts: drop `from`'s receipts that `to` already has, then move the rest
  // after `to`'s highest position, the same way as commit positions.
  db.query(
    `DELETE FROM review_comment_reads WHERE review_id=? AND receipt_key IN (SELECT receipt_key FROM review_comment_reads WHERE review_id=?)`,
  ).run(from, to);
  db.query(
    `UPDATE review_comment_reads SET review_id=?,position=position+(SELECT COALESCE(max(position)+1,0) FROM review_comment_reads WHERE review_id=?) WHERE review_id=?`,
  ).run(to, to, from);
  // When both reviews have a draft, `from`'s replaces `to`'s. When only `to` has
  // one, nothing is inserted and it stays. Draft receipts are a union.
  db.query(`INSERT INTO review_draft_state (review_id,version,body,commit_id) SELECT ?,version,body,commit_id FROM review_draft_state WHERE review_id=?
    ON CONFLICT(review_id) DO UPDATE SET version=excluded.version,body=excluded.body,commit_id=excluded.commit_id`).run(
    to,
    from,
  );
  db.query(
    `INSERT INTO review_draft_receipts (review_id,kind,token) SELECT ?,kind,token FROM review_draft_receipts WHERE review_id=? ON CONFLICT DO NOTHING`,
  ).run(to, from);
  // General conversations and unanchored imports also belong to the surviving review.
  db.query("UPDATE review_threads SET review_id=? WHERE review_id=?").run(to, from);
  // Segment IDs are globally unique, so time moves without deduplication.
  db.query("UPDATE review_active_time SET review_id=? WHERE review_id=?").run(to, from);
  mergeLogicalHunks(db, from, to);
  db.query("UPDATE review_aliases SET review_id=? WHERE review_id=?").run(to, from);
  db.query("UPDATE local_reviews SET review_id=? WHERE review_id=?").run(to, from);
  db.query("UPDATE agent_sessions SET review_id=? WHERE review_id=?").run(to, from);
  db.query("DELETE FROM reviews WHERE id=?").run(from);
  invalidateReconciliations(storage, from);
  invalidateReconciliations(storage, to);
}

/** A bookmark tip can be outside a selected range, so membership cannot be inferred from another role. */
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
    ...(row.local_workspace === null
      ? {}
      : { local: { workspace: row.local_workspace, bookmark: row.local_bookmark! } }),
  };
}
