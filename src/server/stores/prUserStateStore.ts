import type { Database } from "bun:sqlite";

/** Personal choices as stored: `archivedAt` is when the reader archived the PR, or null. */
export interface Personal {
  archivedAt: number | null;
  restoredUntil: number;
  snoozeUntil: number;
}

/** The reader's review attention on a PR: whether new changes need review, and the review they follow. */
export interface PrUserStateRow {
  new_changes: number;
  changes_version: number;
  last_review_id: number | null;
}

/** The reader's personal choices for a PR. A PR without a row has no archive, restore or snooze. */
export function queryPersonal(db: Database, id: string): Personal {
  const saved = db
    .query<
      { archived_at_ms: number | null; restored_until_ms: number; snooze_until_ms: number },
      [string]
    >("SELECT archived_at_ms, restored_until_ms, snooze_until_ms FROM pr_user_state WHERE id=?")
    .get(id);
  return {
    archivedAt: saved?.archived_at_ms ?? null,
    restoredUntil: saved?.restored_until_ms ?? 0,
    snoozeUntil: saved?.snooze_until_ms ?? 0,
  };
}

/** Save the reader's personal choices for a PR, apart from GitHub's data and the tabs' lists. */
export function upsertPersonal(db: Database, id: string, state: Personal): void {
  db.query(`INSERT INTO pr_user_state (id, archived_at_ms, restored_until_ms, snooze_until_ms) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET archived_at_ms=excluded.archived_at_ms, restored_until_ms=excluded.restored_until_ms, snooze_until_ms=excluded.snooze_until_ms`).run(
    id,
    state.archivedAt,
    state.restoredUntil,
    state.snoozeUntil,
  );
}

/** Unarchive a manually archived PR and end its snooze and restore window. */
export function updateUnarchived(db: Database, id: string): void {
  db.query(`UPDATE pr_user_state SET archived_at_ms=NULL, snooze_until_ms=0, restored_until_ms=0
        WHERE id=? AND archived_at_ms IS NOT NULL`).run(id);
}

/** Start tracking the reader's state for a PR, so later new-changes updates have a row to change. */
export function insertUserStateIfMissing(db: Database, pr: string): void {
  db.query("INSERT INTO pr_user_state (id) VALUES (?) ON CONFLICT(id) DO NOTHING").run(pr);
}

/** The reader's attention on a PR, or undefined when Biff isn't tracking it yet. */
export function queryAttention(db: Database, pr: string): PrUserStateRow | undefined {
  return (
    db.query<PrUserStateRow, [string]>("SELECT * FROM pr_user_state WHERE id=?").get(pr) ??
    undefined
  );
}

/** The reader's attention, with the state of the review it follows. */
export function queryAttentionWithReview(
  db: Database,
  pr: string,
): (PrUserStateRow & { state: string | null }) | undefined {
  return (
    db
      .query<
        PrUserStateRow & { state: string | null },
        [string]
      >(`SELECT s.new_changes,s.changes_version,s.last_review_id,r.state
    FROM pr_user_state s LEFT JOIN pr_reviews r ON r.id=s.last_review_id WHERE s.id=?`)
      .get(pr) ?? undefined
  );
}

/**
 * When the reader's latest review handed the PR back to its author, or undefined when it didn't.
 *
 * It did when that review commented or requested changes, GitHub still has it, and nothing new
 * needs the reader's review since.
 */
export function queryWaitingReview(
  db: Database,
  pr: string,
): { submitted_at: string | null } | undefined {
  return (
    db
      .query<{ submitted_at: string | null }, [string]>(`SELECT r.submitted_at FROM pr_user_state s
    JOIN pr_reviews r ON r.id=s.last_review_id WHERE s.id=?
      AND s.new_changes=0 AND r.state IN ('COMMENTED','CHANGES_REQUESTED') AND r.remote_deleted_at IS NULL`)
      .get(pr) ?? undefined
  );
}

/** Whether attention follows a submitted review. */
export function queryFollowsReview(db: Database, pr: string): boolean {
  return Boolean(
    db.query("SELECT id FROM pr_user_state WHERE id=? AND last_review_id IS NOT NULL").get(pr),
  );
}

/** Follow a newly submitted review, and clear new changes when the review covered them. */
export function updateChangesReceipt(
  db: Database,
  pr: string,
  reviewId: number,
  covered: boolean,
): void {
  db.query(
    "UPDATE pr_user_state SET last_review_id=?,new_changes=CASE WHEN ? THEN 0 ELSE new_changes END WHERE id=?",
  ).run(reviewId, Number(covered), pr);
}

/**
 * Mark that a push brought new reviewable code, once the reader has submitted a review.
 *
 * It also ends the snooze of a PR that isn't archived. Call it in the transaction that records
 * the comparison's hunks.
 */
export function updateReviewableChanges(db: Database, pr: string): void {
  // A checked box is not a submitted review. Unreviewed PRs keep their ordinary request status.
  db.query(`UPDATE pr_user_state SET new_changes=1,changes_version=changes_version+1,
    snooze_until_ms=CASE WHEN archived_at_ms IS NULL THEN 0 ELSE snooze_until_ms END
    WHERE id=? AND last_review_id IS NOT NULL`).run(pr);
}

/** Save what the reader left undone when the PR merged; see `missedReviews` in the migrations. */
export function updateMissedReview(
  db: Database,
  pr: string,
  missedRequest: boolean,
  missedFollowUps: number,
): void {
  db.query("UPDATE pr_user_state SET missed_request=?,missed_follow_ups=? WHERE id=?").run(
    Number(missedRequest),
    missedFollowUps,
    pr,
  );
}

/**
 * What the reader left undone when the PR merged, or undefined when they left nothing or have
 * reviewed it since.
 *
 * Their latest completed review counts when GitHub submitted it at or after the merge. Like New
 * changes, an empty Comment review from GitHub doesn't count; see `followLatestReview`.
 */
export function queryMissedReview(
  db: Database,
  pr: string,
): { missedRequest: boolean; missedFollowUps: number } | undefined {
  const row = db
    .query<
      {
        missed_request: number;
        missed_follow_ups: number;
        merged_at_ms: number | null;
        submitted_at: string | null;
      },
      [string]
    >(`SELECT s.missed_request,s.missed_follow_ups,p.merged_at_ms,r.submitted_at
      FROM pr_user_state s JOIN prs p ON p.id=s.id LEFT JOIN pr_reviews r ON r.id=s.last_review_id
      WHERE s.id=? AND p.state='MERGED'`)
    .get(pr);
  // Not merged, or merged with nothing left undone.
  if (!row || row.merged_at_ms === null || (!row.missed_request && !row.missed_follow_ups)) return;
  // A review without a parseable time can't be ordered after the merge, so the PR stays Shipped.
  if (Date.parse(row.submitted_at ?? "") >= row.merged_at_ms) return;
  return { missedRequest: Boolean(row.missed_request), missedFollowUps: row.missed_follow_ups };
}

/** Mark the PR's new changes reviewed. */
export function updateNewChangesCleared(db: Database, pr: string): void {
  db.query("UPDATE pr_user_state SET new_changes=0 WHERE id=?").run(pr);
}
