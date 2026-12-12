import { createHash } from "node:crypto";
import type { Storage } from "../database/storage";
import type { LocalSnapshot } from "../../shared/workingCopies/workingCopies";
import type { ReviewId } from "../../shared/reviews/reviews";
import {
  insertReviewIfMissing,
  queryReviewByAlias,
  queryHasSnapshotCommit,
  updateReviewClosed,
  queryReviewById,
  storeCommitReview,
  storeLocalSnapshot,
  storePullRequest,
  type StoredReview,
} from "./reviewStore";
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
 * The review a bookmark snapshot belongs to, creating it if needed, and record the snapshot's commits and changes.
 *
 * A JJ review follows its changes and commits, and a Git review follows its branch. Old snapshot
 * aliases keep working.
 *
 * In JJ, reusing a bookmark name doesn't keep the review. The bookmark gets a new review when its
 * changes and commits share nothing with the old ones, or when the old review has ended. A local
 * review links to a PR only when Biff has seen its tip as a PR head. For an empty, unbookmarked
 * JJ working commit, Biff also records its parent as a tip if it belongs to the same review.
 */
export function findOrCreateLocalReview(
  storage: Storage,
  snapshot: LocalSnapshot,
  fresh = false,
): Promise<StoredReview> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => {
      const id = storeLocalSnapshot(storage.db, snapshot, fresh, newReviewId());
      linkReviews(storage);
      return queryReviewById(storage.db, id)!;
    })(),
  );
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

/**
 * The review of a single commit, which an agent session on that commit keeps as its own.
 *
 * A bookmark's review comes from `findOrCreateLocalReview`; a single commit has none. Naming it like any local
 * review lets the browser show its discussion, and recording the commit lets comments on it pass
 * `requireReviewSnapshot`. A refreshed session passes its existing `id` to keep the same review.
 */
export function commitReview(
  storage: Storage,
  workingCopy: string,
  commitId: string,
  id: ReviewId = newReviewId(),
): Promise<ReviewId> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => {
      storeCommitReview(storage.db, workingCopy, commitId, id);
      return id;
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
    if (!queryHasSnapshotCommit(storage.db, alias, commitId))
      throw new Error("This snapshot does not belong to the review. Refresh before commenting.");
  });
}

/** Allocate a review ID independently of mutable bookmark names and remote URLs. */
export function newReviewId(): ReviewId {
  return createHash("sha256").update(crypto.randomUUID()).digest("hex") as ReviewId;
}
