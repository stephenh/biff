import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { Storage } from "../database/storage";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import type { ReviewId } from "../../shared/reviews/reviews";
import {
  insertReview,
  updateReviewPrState,
  queryReviewByAlias,
  updateReviewClosed,
  queryReviewById,
  type StoredReview,
} from "../stores/reviewStore";
import { insertReviewAlias, insertReviewAliasIfMissing } from "../stores/reviewAliasStore";
import { queryHasSnapshotCommit, upsertReviewCommits } from "../stores/reviewCommitStore";
import { linkReviews } from "./reviewMerge";

/**
 * The review an alias names, creating it if there isn't one.
 *
 * It waits on the review queue, so review writes that started earlier commit first.
 */
export function findOrCreateReview(storage: Storage, alias: string): Promise<StoredReview> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => insertReviewIfMissing(storage.db, alias, newReviewId()))(),
  );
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
export function insertReviewIfMissing(db: Database, alias: string, id: ReviewId): StoredReview {
  const existing = queryReviewByAlias(db, alias);
  if (existing) return existing;
  insertReview(db, id);
  insertReviewAlias(db, alias, id);
  return { id, closed: false };
}

/**
 * Record a PR's commits, then link it to the local review that recorded its head as a tip.
 *
 * Linking happens only when exactly one local review matches, and it commits with the commits.
 */
export function recordPullRequest(
  storage: Storage,
  pr: string,
  commits: string[],
  closed = false,
  head?: string,
): Promise<StoredReview> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => {
      storePullRequest(storage.db, pr, newReviewId(), commits, closed, head);
      linkReviews(storage);
      return queryReviewByAlias(storage.db, pr)!;
    })(),
  );
}

/** Save the PR and its history in the caller's transaction, before linking it to a local review. */
export function storePullRequest(
  db: Database,
  pr: string,
  newId: ReviewId,
  commits: string[],
  closed: boolean,
  head?: string,
): void {
  const review = insertReviewIfMissing(db, pr, newId);
  updateReviewPrState(db, review.id, pr, closed);
  upsertReviewCommits(db, review.id, "commit_position", commits);
  if (head) upsertReviewCommits(db, review.id, "pr_head_position", [head]);
}

/**
 * Record an agent session's commit on its review, and return the review's ID.
 *
 * A session on a single commit gets a new review. A session on a PR passes the PR's review as `id`,
 * and a refreshed session passes its existing review. Naming it like any local review lets the
 * browser show its discussion, and recording the commit lets comments on it pass
 * `requireReviewSnapshot`.
 */
export function commitReview(
  storage: Storage,
  workingCopy: string,
  commitId: string,
  id: ReviewId = newReviewId(),
): Promise<ReviewId> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => {
      const db = storage.db;
      const alias = reviewAlias({ workingCopy, id });
      const existing = queryReviewById(db, id);
      // A PR's review can exist without an alias for this working copy, so add only the alias.
      if (existing) insertReviewAliasIfMissing(db, alias, id);
      // If Biff merged the PR review while the session waited, its alias now names the local review.
      const review = existing ?? insertReviewIfMissing(db, alias, id);
      upsertReviewCommits(db, review.id, "commit_position", [commitId]);
      return review.id;
    })(),
  );
}

/** End a closed PR's review. The aliases of its old bookmark snapshots stay as they are. */
export function closeReview(storage: Storage, reviewId: ReviewId): Promise<void> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => updateReviewClosed(storage.db, reviewId))(),
  );
}

/** Reject a comment anchored to a commit this review has never recorded in a snapshot. */
export function requireReviewSnapshot(
  storage: Storage,
  alias: string,
  commitId: string,
): Promise<void> {
  return storage.serialize("review", async () => {
    const review = queryReviewByAlias(storage.db, alias);
    if (!review || !queryHasSnapshotCommit(storage.db, review.id, commitId))
      throw new Error("This snapshot does not belong to the review. Refresh before commenting.");
  });
}

/** Allocate a review ID independently of mutable bookmark names and remote URLs. */
export function newReviewId(): ReviewId {
  return createHash("sha256").update(crypto.randomUUID()).digest("hex") as ReviewId;
}
