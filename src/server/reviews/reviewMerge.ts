import type { Database } from "bun:sqlite";
import { storeMergedReviewAliases } from "../stores/reviewAliasStore";
import { storeMergedReviewCommits } from "../stores/reviewCommitStore";
import { updateMergedLocalReviews } from "../stores/localReviewStore";
import type { Storage } from "../database/storage";
import type { ReviewId } from "../../shared/reviews/reviews";
import {
  updateReconciledHeadsCleared,
  deleteReview,
  queryLinkCandidates,
  updateMergedReview,
} from "../stores/reviewStore";
import { storeMergedCommentReads } from "../stores/reviewCommentReadStore";
import { updateMergedPendingReviewReceipts } from "../stores/pendingReviewReceiptStore";
import { updateMergedPendingReview } from "../stores/pendingReviewStore";
import { updateMergedThreads } from "../stores/reviewThreadStore";
import { updateMergedActiveTime } from "../stores/reviewActiveTimeStore";
import { updateAnchorsToHunk } from "../stores/threadAnchorStore";
import { insertMergedHunkObservations } from "../stores/logicalHunkObservationStore";
import {
  deleteLogicalHunk,
  queryLogicalHunks,
  queryMatchingHunk,
  updateHunkReview,
  updateMergedHunk,
  updateMergedHunkHistory,
} from "../stores/logicalHunkStore";
import { updateMergedSessions } from "../stores/agentSessionStore";
import { invalidateHunkGenerations } from "../progress/hunkGenerations";

/**
 * Merge a PR's review into the local review that recorded its head as a tip.
 *
 * It runs inside the caller's transaction. `findOrCreateLocalReview` and `recordPullRequest` call
 * it after they record new commits, so the merge commits or rolls back with those commits.
 */
export function linkReviews(storage: Storage): void {
  const pairs = queryLinkCandidates(storage.db);
  // Merge only one-to-one matches. If a local review matches two PRs, or a PR
  // matches two local reviews, Biff can't tell which pair is one review, so nothing merges.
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
 * Move every row of the PR's review `from` onto the local review `to`, then delete `from`.
 *
 * Moved rows keep their IDs. When both reviews hold the same row, such as one commit or one read
 * receipt, `to` keeps a single copy. A PR's review has no JJ changes, so there are none to move.
 */
function mergeReviews(storage: Storage, from: ReviewId, to: ReviewId): void {
  const db = storage.db;
  updateMergedReview(db, from, to);
  storeMergedReviewCommits(db, from, to);
  storeMergedReviewAliases(db, from, to);
  updateMergedLocalReviews(db, from, to);
  storeMergedCommentReads(db, from, to);
  // Only the PR page saves drafts and publication receipts, using the PR alias.
  // Before this merge, the local review had no PR alias, so it has no draft or receipts of its own.
  updateMergedPendingReview(db, from, to);
  updateMergedPendingReviewReceipts(db, from, to);
  // General conversations and threads imported without an anchor move too.
  updateMergedThreads(db, from, to);
  updateMergedActiveTime(db, from, to);
  mergeHunks(db, from, to);
  // Merged hunks change what each source last saw, so both reconcile again.
  updateReconciledHeadsCleared(db, to);
  updateMergedSessions(db, from, to);
  deleteReview(db, from);
  invalidateHunkGenerations(storage, from);
  invalidateHunkGenerations(storage, to);
}

/** Move hunks from `from` to `to`. When both reviews contain the same edit, keep the hunk ID from `to`. */
export function mergeHunks(db: Database, from: ReviewId, to: ReviewId): void {
  for (const row of queryLogicalHunks(db, from)) {
    // Look up each hunk again in `to` because an earlier iteration may have moved a duplicate there.
    const target = queryMatchingHunk(db, to, row);
    if (!target) {
      updateHunkReview(db, row.id, to);
      continue;
    }
    updateMergedHunk(db, row, target);
    // Anchors block deletion, while SQLite deletes observations with the hunk.
    // Repoint anchors without changing their coordinates and copy the history first.
    updateAnchorsToHunk(db, row.id, target.id);
    updateMergedHunkHistory(db, row, target.id);
    insertMergedHunkObservations(db, row.id, target.id);
    deleteLogicalHunk(db, row.id);
  }
}
