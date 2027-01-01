import type { Database } from "bun:sqlite";
import type { GitHubComment } from "../../shared/discussions/githubComments";
import { withoutPublicationMarker } from "../github/publicationMarkers";
import {
  queryReviewChangedSince,
  updateMissingReviewsDeleted,
  upsertReview,
} from "../stores/prReviewStore";

/**
 * Import every page of GitHub reviews in the conversation's transaction.
 * Return false if Biff saved a newer receipt so the caller knows to refresh again.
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

/** Record a review Biff submitted, stamped so an import that started earlier keeps it. */
export function saveReviewReceipt(db: Database, pr: string, review: GitHubComment): void {
  writeReview(db, pr, review, Date.now());
}

/** Save the review with Biff's change time, or pass null on import to preserve the previous time. */
function writeReview(db: Database, pr: string, review: GitHubComment, stamp: number | null): void {
  // A hidden publication marker alone would make an empty summary count as unread.
  upsertReview(db, pr, review, withoutPublicationMarker(review.body ?? ""), stamp);
}
