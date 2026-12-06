import type { Database } from "bun:sqlite";
import type { Storage } from "../database/storage";
import type { PullRequestStatus } from "../../shared/types";
import type { InboxPR } from "../../shared/inbox/inbox";
import { queryReviewByAlias, queryReconciledCursors } from "../reviews/reviewStore";
import { invalidateSinceReview } from "../progress/sinceReview";
import { updateSinceReviewCleared } from "../progress/hunkStore";
import {
  updateReviewBasesCleared,
  queryLatestCompletedReview,
  queryReviewGitHubId,
} from "../pullRequests/pullRequestStore";
import {
  queryAttention,
  queryAttentionWithReview,
  queryChangesViewer,
  updateNewChangesCleared,
  queryFollowsReview,
  upsertChangesViewer,
  updateChangesReceipt,
  queryWaitingReview,
} from "./inboxStore";

/** The PR head and new-changes version the reader saw, so a later push isn't marked reviewed. */
export interface NewChangesVersion {
  head: string;
  version: number;
}

/**
 * Record which account's new changes the PR tracks.
 *
 * When the account changes, this wipes the old account's since-review labels (`since_review`) and
 * review comparison bases (`comparison_base_sha`), so the new reader doesn't inherit them.
 */
export function recordNewChangesViewer(db: Database, pr: string, viewer: string): void {
  const previous = queryChangesViewer(db, pr);
  if (previous && previous.toLowerCase() !== viewer.toLowerCase()) {
    const review = queryReviewByAlias(db, pr);
    if (review) updateSinceReviewCleared(db, review.id);
    // Membership is personal, so switching accounts also invalidates old capture evidence.
    updateReviewBasesCleared(db, pr);
  }
  upsertChangesViewer(db, pr, viewer);
}

/** Project the durable boolean and the previous review's context onto all PR surfaces. */
export function newChangesStatus(
  db: Database,
  pr: string,
  viewer: string,
): Partial<PullRequestStatus> {
  const row = queryAttentionWithReview(db, pr, viewer);
  if (!row) return {};
  if (!row.new_changes && row.changes_version === 0) return {};
  return {
    viewerNewChanges: Boolean(row.new_changes),
    newChangesVersion: row.changes_version,
    previousReviewState: row.state ?? undefined,
  };
}

/**
 * Whether my latest review handed the PR back to its author, and when.
 *
 * It did when that review commented or requested changes, GitHub still has it, and nothing new
 * needs my review since. Callers also require the PR to be open and not requesting my review.
 * I.e. my CHANGES_REQUESTED review at 10:00 shows "Waiting · reviewed 10:00" until the author
 * pushes reviewable changes or re-requests me. An unchanged rebase keeps it, and marking new
 * changes reviewed brings it back.
 */
export function reviewWaitingStatus(
  db: Database,
  pr: string,
  viewer: string,
): Pick<InboxPR, "waitingOnAuthor" | "waitingSince"> {
  const row = queryWaitingReview(db, pr, viewer);
  return row ? { waitingOnAuthor: true, waitingSince: row.submitted_at ?? undefined } : {};
}

/** Imported completed reviews need one quiet inventory before future changes can be detected. */
export function needsNewChangesBaseline(db: Database, pr: string): boolean {
  const review = queryReviewByAlias(db, pr);
  const cursors = review && queryReconciledCursors(db, review.id);
  return Boolean(cursors && cursors.prBase === null && queryFollowsReview(db, pr));
}

/**
 * Measure new changes from the reader's latest completed review, once per review.
 *
 * When that review covered the current head, this clears the PR's new changes. A version the reader saw
 * (`seen`) must never clear a newer push: its head protects against older commits, and its version
 * also protects against a base change at the same head.
 */
export function followLatestReview(
  db: Database,
  pr: string,
  viewer: string,
  seen?: NewChangesVersion,
  submittedReview?: number,
): void {
  const review = queryReviewByAlias(db, pr);
  if (review) invalidateSinceReview(db, review.id, viewer);
  const current = queryAttention(db, pr, viewer);
  if (!current) return;

  // GitHub also creates empty COMMENTED reviews for standalone inline comments. Only a summary,
  // an explicit Biff submission, or its retained receipt proves a completed comment-only review.
  const latest = queryLatestCompletedReview(
    db,
    pr,
    viewer,
    submittedReview ?? null,
    current.last_review_id,
  );
  if (!latest || latest.id === current.last_review_id) return;
  const previous =
    current.last_review_id === null ? undefined : queryReviewGitHubId(db, current.last_review_id);
  if (previous !== undefined && previous >= latest.github_id) return;

  const comparison = review && queryReconciledCursors(db, review.id);
  const head = seen?.head ?? latest.commit_sha;
  const covered = Boolean(
    head && head === comparison?.prHead && (!seen || seen.version === current.changes_version),
  );

  updateChangesReceipt(db, pr, latest.id, covered);
}

/** Acknowledge only the displayed version; retries are harmless until another change is discovered. */
export function acknowledgeNewChanges(
  storage: Storage,
  pr: string,
  viewer: string,
  seen: NewChangesVersion,
): Promise<void> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => {
      const status = newChangesStatus(storage.db, pr, viewer);
      const review = queryReviewByAlias(storage.db, pr);
      const comparison = review && queryReconciledCursors(storage.db, review.id);
      if (status.newChangesVersion !== seen.version || comparison?.prHead !== seen.head) {
        throw new Error("The PR changed. Refresh it before marking its changes reviewed.");
      }
      updateNewChangesCleared(storage.db, pr);
    })(),
  );
}
