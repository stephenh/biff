import type { Database } from "bun:sqlite";
import type { Storage } from "../database/storage";
import type { PullRequestStatus } from "../../shared/pullRequests/pullRequests";
import type { InboxPR } from "../../shared/inbox/inbox";
import { queryReviewByAlias, queryReconciledCursors } from "../reviews/reviewStore";
import { invalidateSinceReview } from "../progress/sinceReview";
import { queryLatestCompletedReview, queryReviewGitHubId } from "../pullRequests/pullRequestStore";
import {
  queryAttention,
  queryAttentionWithReview,
  updateNewChangesCleared,
  queryFollowsReview,
  updateChangesReceipt,
  queryWaitingReview,
} from "./inboxStore";

/** The PR head and new-changes version the reader saw, so a later push isn't marked reviewed. */
export interface NewChangesVersion {
  head: string;
  version: number;
}

/**
 * The PR's new changes for the browser: whether a push brought new work since the reader's last
 * review, its version, and that review's state. Empty until Biff first flags new changes.
 */
export function newChangesStatus(db: Database, pr: string): Partial<PullRequestStatus> {
  const row = queryAttentionWithReview(db, pr);
  if (!row) return {};
  if (!row.new_changes && row.changes_version === 0) return {};
  return {
    viewerNewChanges: Boolean(row.new_changes),
    newChangesVersion: row.changes_version,
    previousReviewState: row.state ?? undefined,
  };
}

/**
 * Whether the reader's latest review handed the PR back to its author, and when.
 *
 * It did when that review commented or requested changes, GitHub still has it, and nothing new
 * needs the reader's review since. Callers also require the PR to be open and not requesting the
 * reader's review. I.e. the reader's CHANGES_REQUESTED review at 10:00 shows "Waiting · reviewed
 * 10:00" until the author pushes reviewable changes or re-requests the reader. An unchanged rebase
 * keeps it, and marking new changes reviewed brings it back.
 */
export function reviewWaitingStatus(
  db: Database,
  pr: string,
): Pick<InboxPR, "waitingOnAuthor" | "waitingSince"> {
  const row = queryWaitingReview(db, pr);
  return row ? { waitingOnAuthor: true, waitingSince: row.submitted_at ?? undefined } : {};
}

/**
 * Whether the PR needs a first classified comparison before a push can show as new changes.
 *
 * That's the case when Biff follows a completed review of the reader's, but no comparison has
 * recorded a base yet. The first comparison only records the PR's hunks; it flags nothing.
 */
export function needsNewChangesBaseline(db: Database, pr: string): boolean {
  const review = queryReviewByAlias(db, pr);
  const cursors = review && queryReconciledCursors(db, review.id);
  return Boolean(cursors && cursors.prBase === null && queryFollowsReview(db, pr));
}

/**
 * Follow the reader's latest completed review, and clear new changes when that review covers them.
 *
 * `pr_user_state.last_review_id` names the review that new changes are measured from. This moves it
 * to the reader's newest completed review, once per review:
 * - `latest` is the reader's newest approval, change request, dismissal or commented review. An
 *   empty commented review counts only when Biff submitted it (`submittedReview`) or already
 *   follows it, because GitHub also creates one for each standalone inline comment.
 * - `previous` is the GitHub ID of the review Biff already follows. GitHub's review IDs only grow,
 *   so `previous >= latest.github_id` means the followed review is the same or newer, and nothing
 *   changes. I.e. following review 42, a refresh whose newest review is 40 stays on 42.
 * - `covered` holds when the review saw the last comparison's head: `seen.head` when the reader
 *   passed `seen`, otherwise the review's commit. With `seen`, its version must also still be
 *   current, so a base change at the same head isn't cleared. I.e. with the last comparison at
 *   head abc, a review of abc clears new changes, and a review of an older head leaves them set.
 *
 * It first clears the since-review labels when the reader's latest submitted review has no
 * recorded base; see `invalidateSinceReview`.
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
  const current = queryAttention(db, pr);
  if (!current) return;

  // GitHub also creates empty COMMENTED reviews for standalone inline comments. A comment-only
  // review counts as completed only with a summary, when Biff submitted it, or when Biff follows
  // it.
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

/**
 * Mark the PR's new changes reviewed, when `seen` is still their current version and head.
 *
 * Otherwise it throws and asks the reader to refresh, so a newer push isn't marked reviewed.
 * Repeating the same call is harmless.
 */
export function acknowledgeNewChanges(
  storage: Storage,
  pr: string,
  viewer: string,
  seen: NewChangesVersion,
): Promise<void> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => {
      const status = newChangesStatus(storage.db, pr);
      const review = queryReviewByAlias(storage.db, pr);
      const comparison = review && queryReconciledCursors(storage.db, review.id);
      if (status.newChangesVersion !== seen.version || comparison?.prHead !== seen.head) {
        throw new Error("The PR changed. Refresh it before marking its changes reviewed.");
      }
      updateNewChangesCleared(storage.db, pr);
    })(),
  );
}
