import type { Storage } from "../database/storage";
import type { TrackedPullRequest } from "../../shared/prs/inbox/inbox";
import { prFollowUpCount } from "../reviews/followUps";
import { queryPullRequestRow, queryViewerRequestedAt, updateLifecycle } from "../stores/prStore";
import { insertUserStateIfMissing, updateMissedReview } from "../stores/prUserStateStore";
import { queryTrackedPr, updateAutoArchived } from "../stores/inboxTrackedPrStore";

/** What GitHub says about whether a PR is open, closed or merged. Times are ISO strings. */
export type Lifecycle = Pick<TrackedPullRequest, "state" | "closedAt" | "mergedAt">;

/**
 * Save whether the PR is open, closed or merged, and when. The inbox and the PR page both call it.
 *
 * When a Needs Review PR has just merged, it first saves what the reader left undone; see
 * `saveMissedReview`. Reopening a PR clears its automatic archive. Call it after `storeSummary`
 * creates the PR's row, and before `updateStatus` replaces the saved review request.
 *
 * GitHub's closure time is saved once; a missing timestamp must not restart the clock on every poll.
 * The PR page's status read has no times, so it keeps the saved ones until the inbox reads them.
 */
export function saveLifecycle(
  storage: Storage,
  viewer: string,
  id: string,
  lifecycle: Lifecycle,
  now: number,
): void {
  const db = storage.db;
  const saved = queryPullRequestRow(db, id);
  if (saved?.state === "OPEN" && lifecycle.state === "MERGED")
    saveMissedReview(storage, viewer, id);

  // An open PR has no closure time. A closed one uses GitHub's time when it parses.
  // Without one, keep the time saved earlier, or start the clock now the first time.
  const closedTime = Date.parse(lifecycle.closedAt ?? "");
  const closedAt =
    lifecycle.state === "OPEN"
      ? null
      : Number.isFinite(closedTime)
        ? closedTime
        : (saved?.closed_at_ms ?? now);
  // GitHub closes a PR when it merges it, so a merge without its own time uses the closure's.
  const mergedTime = Date.parse(lifecycle.mergedAt ?? "");
  const mergedAt =
    lifecycle.state !== "MERGED" ? null : Number.isFinite(mergedTime) ? mergedTime : closedAt;
  updateLifecycle(db, id, lifecycle.state, closedAt, mergedAt);
  if (lifecycle.state === "OPEN") updateAutoArchived(db, id, null);
}

/**
 * Save what the reader left undone when a Needs Review PR merged: a review request GitHub still
 * made, and their open follow-ups. Either one puts the PR in Shipped.
 *
 * It reads the request from the status the last open read saved, because GitHub may drop a request
 * when the PR merges. So Biff misses a request and a merge that both land between reads. A manual
 * archive removed the request, so it never counts.
 */
function saveMissedReview(storage: Storage, viewer: string, id: string): void {
  const db = storage.db;
  if (queryTrackedPr(db, id)?.view !== "requested") return;
  insertUserStateIfMissing(db, id);
  updateMissedReview(
    db,
    id,
    queryViewerRequestedAt(db, id, viewer) !== undefined,
    prFollowUpCount(storage, id),
  );
}
