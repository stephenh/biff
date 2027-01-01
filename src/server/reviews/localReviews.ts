import type { Database } from "bun:sqlite";
import type { Storage } from "../database/storage";
import type { LocalSnapshot } from "../../shared/workingCopies/workingCopies";
import type { ReviewId } from "../../shared/reviews/reviews";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import {
  queryReviewById,
  updateReviewClosed,
  updateReviewBookmark,
  updateReviewBookmarkCleared,
  type StoredReview,
} from "../stores/reviewStore";
import { queryLocalReview, upsertLocalReview } from "../stores/localReviewStore";
import { queryHasSnapshotCommit, upsertReviewCommits } from "../stores/reviewCommitStore";
import { insertReviewChanges, queryReviewChanges } from "../stores/reviewChangeStore";
import { insertReviewIfMissing, newReviewId } from "./reviews";
import { linkReviews } from "./reviewMerge";
import {
  beginReplacementGeneration,
  canContinueLocalRead,
  type HunkGeneration,
} from "./hunkGenerations";

/**
 * Find or create the bookmark's review and record the snapshot's commits and changes.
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

/** Close the PR's review and select its replacement. Omit the hunk token for stale reads. */
export function restartLocalReview(
  storage: Storage,
  snapshot: LocalSnapshot,
  token: HunkGeneration,
): Promise<{ identity: StoredReview; token?: HunkGeneration }> {
  const db = storage.db;
  return storage.serialize("review", async () =>
    db.transaction(() => {
      updateReviewClosed(db, token.review);
      // The first response opens a replacement even if a newer request is still pending.
      // Only the newest pending read can reuse that replacement and update its first comparison.
      const current = queryLocalReview(db, bookmarkKey(snapshot))!;
      if (current.id !== token.review && !canContinueLocalRead(storage, current.id, token))
        return { identity: queryReviewById(db, current.id)! };
      const id = storeLocalSnapshot(db, snapshot, false, newReviewId(), current);
      linkReviews(storage);
      return {
        identity: queryReviewById(db, id)!,
        token: beginReplacementGeneration(storage, id, token),
      };
    })(),
  );
}

/** Select and save a bookmark's review in the caller's transaction, before linking it to a PR. */
export function storeLocalSnapshot(
  db: Database,
  snapshot: LocalSnapshot,
  fresh: boolean,
  newId: ReviewId,
  review = queryLocalReview(db, bookmarkKey(snapshot)),
): ReviewId {
  const workingCopy = snapshot.workingCopy.id;
  const bookmark = snapshot.bookmark || "";
  const commits = snapshot.revisions.map((revision) => revision.commit_id);
  const changes = snapshot.revisions.map((revision) => revision.change_id);

  // A Git branch has no JJ change identity. Its review lasts until explicitly reset or closed.
  const previousChanges =
    review && !fresh && !review.closed && snapshot.workingCopy.vcs !== "git" && changes.length
      ? queryReviewChanges(db, review.id)
      : [];
  const unrelated =
    review &&
    previousChanges.length > 0 &&
    !changes.some((id) => previousChanges.includes(id)) &&
    !commits.some((id) => queryHasSnapshotCommit(db, review.id, id));
  let id: ReviewId;
  if (!review || fresh || review.closed || unrelated) {
    if (review) updateReviewBookmarkCleared(db, review.id);
    // Keep the historical local alias prefix for both backends so existing aliases stay valid.
    id = insertReviewIfMissing(db, reviewAlias({ workingCopy, id: newId }), newId).id;
    upsertLocalReview(db, bookmarkKey(snapshot), id);
  } else id = review.id;

  upsertReviewCommits(db, id, "commit_position", commits);
  // A named bookmark identifies the PR even if an agent edited @ above it.
  // For unbookmarked JJ work, the author can push either @ or its parent when @ is empty.
  const tips = [(snapshot.bookmarkTip ?? snapshot.tip ?? snapshot.selected).commit_id];
  if (snapshot.emptyWorkingCopyParent) tips.push(snapshot.emptyWorkingCopyParent);
  upsertReviewCommits(db, id, "bookmark_tip_position", tips);
  insertReviewChanges(db, id, changes);
  updateReviewBookmark(db, id, workingCopy, bookmark);
  return id;
}

/** Scope each bookmark to its checkout, including the empty name for unbookmarked work. */
function bookmarkKey(snapshot: LocalSnapshot): string {
  return JSON.stringify([snapshot.workingCopy.id, snapshot.bookmark || ""]);
}
