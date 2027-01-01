import type { Database } from "bun:sqlite";
import type { GitHubComment } from "../../shared/reviews/githubComments";
import { withoutPublicationMarker } from "../github/publicationMarkers";
import {
  queryReviewChangedSince,
  updateMissingReviewsDeleted,
  upsertReview,
} from "../stores/prReviewStore";

/**
 * Save the complete list of GitHub reviews in the conversation's transaction.
 * Biff marks missing reviews as deleted, so callers must supply every page.
 * Return false if Biff saved a receipt at or after `startedAt` and the caller needs to refresh again.
 */
export function importReviews(
  db: Database,
  pr: string,
  reviews: GitHubComment[],
  startedAt: number,
  at: string,
): boolean {
  const githubIds = new Set<number>();
  let complete = true;
  for (const review of reviews) {
    githubIds.add(review.id);
    if (queryReviewChangedSince(db, pr, review.id, startedAt)) complete = false;
    else writeReview(db, pr, review, null);
  }
  const deletionsComplete = updateMissingReviewsDeleted(db, pr, githubIds, startedAt, at);
  return complete && deletionsComplete;
}

/** Record when Biff saved the submission so an earlier import can't overwrite or delete the review. */
export function saveReviewReceipt(db: Database, pr: string, review: GitHubComment): void {
  writeReview(db, pr, review, Date.now());
}

/** Save the review with Biff's change time, or pass null on import to preserve the previous time. */
function writeReview(db: Database, pr: string, review: GitHubComment, stamp: number | null): void {
  // A hidden publication marker alone would make an empty summary count as unread.
  upsertReview(db, pr, review, withoutPublicationMarker(review.body ?? ""), stamp);
}
