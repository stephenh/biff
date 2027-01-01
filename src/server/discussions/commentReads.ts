import type { Storage } from "../database/storage";
import type { ReviewId } from "../../shared/reviews/reviews";
import type { PullEvent } from "../../shared/inbox/inbox";
import { commentReadKey, isAutoReadAuthor } from "../../shared/discussions/commentActivity";
import { queryReviewByAlias } from "../stores/reviewStore";
import { findOrCreateReview } from "../reviews/reviews";
import { insertCommentReads, queryCommentReads } from "../stores/reviewCommentReadStore";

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
      insertCommentReads(storage.db, reviewId, keys);
      return queryCommentReads(storage.db, reviewId);
    })(),
  );
}

/**
 * The read receipts of the review an alias names, such as `owner/name/12`.
 *
 * The inbox reads receipts for PRs nobody has opened in Biff, so this never creates a review.
 */
export function commentReadsByAlias(storage: Storage, alias: string): string[] {
  const review = queryReviewByAlias(storage.db, alias);
  return review ? queryCommentReads(storage.db, review.id) : [];
}

/**
 * Mark the comments by auto-read authors, such as review bots, as read.
 *
 * They get ordinary read receipts, the same as messages the reader marks read.
 */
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
