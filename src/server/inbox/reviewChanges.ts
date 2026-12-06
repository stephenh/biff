import type { Database } from "bun:sqlite";
import type { Storage } from "../database/storage";
import type { PullRequestStatus } from "../../shared/types";
import type { InboxPR } from "../../shared/inbox/inbox";
import { queryReviewByAlias, queryReconciledCursors } from "../reviews/reviewStore";
import { invalidateSinceReview } from "../progress/sinceReview";
import { updateSinceReviewCleared } from "../progress/hunkStore";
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

export interface ReviewChangesReceipt {
  head: string;
  version: number;
}

/** Register the authenticated reader without inheriting another account's review attention. */
export function registerReviewChanges(db: Database, pr: string, viewer: string): void {
  const previous = queryChangesViewer(db, pr);
  if (previous && previous.toLowerCase() !== viewer.toLowerCase()) {
    const review = queryReviewByAlias(db, pr);
    if (review) updateSinceReviewCleared(db, review.id);
    // Membership is personal, so switching accounts also invalidates old capture evidence.
    db.query("UPDATE pr_reviews SET comparison_base_sha=NULL WHERE pr_id=?").run(pr);
  }
  upsertChangesViewer(db, pr, viewer);
}

/** Project the durable boolean and the previous review's context onto all PR surfaces. */
export function reviewChangesStatus(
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
export function needsReviewChangesBaseline(db: Database, pr: string): boolean {
  const review = queryReviewByAlias(db, pr);
  const cursors = review && queryReconciledCursors(db, review.id);
  return Boolean(cursors && cursors.prBase === null && queryFollowsReview(db, pr));
}

/**
 * Observe each submitted review once; an old receipt must never clear a newer push.
 *
 * Head identity protects older commits; the admission version also protects base changes at the same head.
 */
export function observeReviewChanges(
  db: Database,
  pr: string,
  viewer: string,
  receipt?: ReviewChangesReceipt,
  submittedReview?: number,
): void {
  const review = queryReviewByAlias(db, pr);
  if (review) invalidateSinceReview(db, review.id, viewer);
  const current = queryAttention(db, pr, viewer);
  if (!current) return;

  // GitHub also creates empty COMMENTED reviews for standalone inline comments. Only a summary,
  // an explicit Biff submission, or its retained receipt proves a completed comment-only review.
  const latest = db
    .query<
      { id: number; github_id: number; commit_sha: string | null; state: string },
      [string, string, number | null, number | null]
    >(`SELECT id,github_id,commit_sha,state FROM pr_reviews
    WHERE pr_id=? AND login=? COLLATE NOCASE AND state IN ('APPROVED','CHANGES_REQUESTED','COMMENTED','DISMISSED') AND remote_deleted_at IS NULL
      AND (state!='COMMENTED' OR has_body=1 OR github_id=? OR id=?)
    ORDER BY github_id DESC LIMIT 1`)
    .get(pr, viewer, submittedReview ?? null, current.last_review_id);
  if (!latest || latest.id === current.last_review_id) return;
  const previous =
    current.last_review_id === null
      ? undefined
      : db
          .query<{ github_id: number }, [number]>("SELECT github_id FROM pr_reviews WHERE id=?")
          .get(current.last_review_id);
  if (previous && previous.github_id >= latest.github_id) return;

  const comparison = review && queryReconciledCursors(db, review.id);
  const head = receipt?.head ?? latest.commit_sha;
  const covered = Boolean(
    head &&
    head === comparison?.prHead &&
    (!receipt || receipt.version === current.changes_version),
  );

  updateChangesReceipt(db, pr, latest.id, covered);
}

/** Acknowledge only the displayed version; retries are harmless until another change is discovered. */
export function acknowledgeReviewChanges(
  storage: Storage,
  pr: string,
  viewer: string,
  receipt: ReviewChangesReceipt,
): Promise<void> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => {
      const status = reviewChangesStatus(storage.db, pr, viewer);
      const review = queryReviewByAlias(storage.db, pr);
      const comparison = review && queryReconciledCursors(storage.db, review.id);
      if (status.newChangesVersion !== receipt.version || comparison?.prHead !== receipt.head) {
        throw new Error("The PR changed. Refresh it before marking its changes reviewed.");
      }
      updateNewChangesCleared(storage.db, pr);
    })(),
  );
}
