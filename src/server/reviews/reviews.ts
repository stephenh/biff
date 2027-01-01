import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { Storage } from "../database/storage";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import type { ReviewId } from "../../shared/reviews/reviews";
import {
  insertReview,
  updateReviewPrState,
  queryReviewByAlias,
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
 * Record the commit and checkout alias in the session's transaction.
 * When the caller omits `review`, start a review for the standalone commit.
 */
export function storeSessionCommit(
  db: Database,
  workingCopy: string,
  commitId: string,
  review?: StoredReview,
): ReviewId {
  const id = review?.id ?? newReviewId();
  const alias = reviewAlias({ workingCopy, id });
  if (review) insertReviewAliasIfMissing(db, alias, id);
  else insertReviewIfMissing(db, alias, id);
  upsertReviewCommits(db, id, "commit_position", [commitId]);
  return id;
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
