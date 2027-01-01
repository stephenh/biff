import type { Database } from "bun:sqlite";
import type { Storage } from "../database/storage";
import type { LocalSnapshot } from "../../shared/workingCopies/workingCopies";
import type { ReviewId } from "../../shared/reviews/reviews";
import { reviewAlias } from "../../shared/reviews/reviewAliases";
import {
  queryReviewById,
  queryReviewMetadata,
  updateReviewBookmark,
  updateReviewBookmarkCleared,
  type StoredReview,
} from "../stores/reviewStore";
import { queryLocalReviewId, upsertLocalReview } from "../stores/localReviewStore";
import { upsertReviewCommits } from "../stores/reviewCommitStore";
import { insertReviewChanges } from "../stores/reviewChangeStore";
import { insertReviewIfMissing, newReviewId } from "./reviews";
import { linkReviews } from "./reviewMerge";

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

/** Select and save a bookmark's review in the caller's transaction, before linking it to a PR. */
export function storeLocalSnapshot(
  db: Database,
  snapshot: LocalSnapshot,
  fresh: boolean,
  newId: ReviewId,
): ReviewId {
  const workingCopy = snapshot.workingCopy.id;
  const bookmark = snapshot.bookmark || "";
  const workingCopyBookmark = JSON.stringify([workingCopy, bookmark]);
  const previous = queryLocalReviewId(db, workingCopyBookmark);
  const review = previous ? queryReviewMetadata(db, previous) : undefined;
  const commits = snapshot.revisions.map((revision) => revision.commit_id);
  const changes = snapshot.revisions.map((revision) => revision.change_id);

  // A Git branch has no JJ change identity. Its review lasts until explicitly reset or closed.
  const unrelated =
    snapshot.workingCopy.vcs !== "git" &&
    review &&
    changes.length > 0 &&
    review.changes.length > 0 &&
    !changes.some((id) => review.changes.includes(id)) &&
    !commits.some((id) => review.commits.includes(id));
  let id: ReviewId;
  if (!review || fresh || review.closed || unrelated) {
    if (review) updateReviewBookmarkCleared(db, review.id);
    // Keep the historical local alias prefix for both backends so existing aliases stay valid.
    id = insertReviewIfMissing(db, reviewAlias({ workingCopy, id: newId }), newId).id;
    upsertLocalReview(db, workingCopyBookmark, newId);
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
