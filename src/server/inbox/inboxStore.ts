import type { Database } from "bun:sqlite";
import type { InboxTab, TrackedPullRequest } from "../../shared/inbox/inbox";

/** One inbox tab's last refresh: when it finished, and the error if it failed. */
export interface StoredQueue {
  id: number;
  updated_at_ms: number;
  error: string | null;
}

/** A PR the inbox remembers in a tab, whether or not discovery still returns it. */
export interface TrackedPR {
  id: string;
  /** The column keeps its original name; it holds the inbox tab. */
  view: InboxTab;
  state: TrackedPullRequest["state"];
  closed_at_ms: number | null;
  auto_archived_at_ms: number | null;
}

/** Personal choices as stored: `archivedAt` is when the reader archived the PR, or null. */
export interface Personal {
  archivedAt: number | null;
  restoredUntil: number;
  snoozeUntil: number;
}

/** The reader's review attention on a PR: whether new changes need review, and the review they follow. */
export interface Attention {
  new_changes: number;
  changes_version: number;
  last_review_id: number | null;
}

/** One tab's last refresh, or undefined before the first. */
export function queryInboxQueue(db: Database, tab: InboxTab): StoredQueue | undefined {
  return (
    db.query<StoredQueue, [string]>("SELECT * FROM inbox_queues WHERE queue_view=?").get(tab) ??
    undefined
  );
}

/** The PRs that a tab's last refresh listed, by the queue's ID. */
export function queryQueuedPrIds(db: Database, queueId: number): string[] {
  return db
    .query<{ pr_id: string }, [number]>(
      "SELECT pr_id FROM inbox_queue_prs WHERE queue_id=? ORDER BY pr_id",
    )
    .all(queueId)
    .map((row) => row.pr_id);
}

/**
 * Replace a tab's queue with these PRs, skipping any without a saved PR row, and clear its error.
 *
 * It upserts the tab's queue row, deletes the PRs it listed, then inserts the new ones.
 */
export function storeQueue(
  db: Database,
  tab: InboxTab,
  updatedAtMs: number,
  ids: Iterable<string>,
): void {
  const queue = db
    .query<
      { id: number },
      [string, number]
    >(`INSERT INTO inbox_queues (queue_view, updated_at_ms) VALUES (?, ?)
        ON CONFLICT(queue_view) DO UPDATE SET updated_at_ms=excluded.updated_at_ms, error=NULL RETURNING id`)
    .get(tab, updatedAtMs)!;
  db.query("DELETE FROM inbox_queue_prs WHERE queue_id=?").run(queue.id);
  const add = db.query(
    "INSERT INTO inbox_queue_prs (queue_id, pr_id) SELECT ?, id FROM prs WHERE id=?",
  );
  for (const id of ids) add.run(queue.id, id);
}

/** Record a failed refresh, keeping the tab's last listing. */
export function upsertQueueError(db: Database, tab: InboxTab, error: string): void {
  db.query(
    "INSERT INTO inbox_queues(queue_view, updated_at_ms, error) VALUES (?, 0, ?) ON CONFLICT(queue_view) DO UPDATE SET error=excluded.error",
  ).run(tab, error);
}

/** Drop automatically archived PRs from a tab's queue. */
export function deleteAutoArchived(db: Database, tab: InboxTab): void {
  db.query(`DELETE FROM inbox_queue_prs
        WHERE queue_id=(SELECT id FROM inbox_queues WHERE queue_view=?)
          AND pr_id IN (SELECT id FROM inbox_tracked_prs WHERE auto_archived_at_ms IS NOT NULL)`).run(
    tab,
  );
}

/** The repository filter a tab remembers, or undefined before one is chosen. */
export function queryInboxRepository(db: Database, tab: InboxTab): string | undefined {
  return (
    db
      .query<{ repository: string }, [string]>(
        "SELECT repository FROM inbox_preferences WHERE queue_view=?",
      )
      .get(tab)?.repository ?? undefined
  );
}

/** Remember a tab's repository filter. */
export function upsertInboxRepository(db: Database, tab: InboxTab, repository: string): void {
  db.query(
    "INSERT INTO inbox_preferences (queue_view, repository) VALUES (?, ?) ON CONFLICT(queue_view) DO UPDATE SET repository=excluded.repository",
  ).run(tab, repository);
}

/** The PRs a tab remembers. */
export function queryTrackedPrs(db: Database, tab: InboxTab): TrackedPR[] {
  return db.query<TrackedPR, [string]>("SELECT * FROM inbox_tracked_prs WHERE view=?").all(tab);
}

/** One remembered PR. */
export function queryTrackedPr(db: Database, id: string): TrackedPR | undefined {
  return (
    db.query<TrackedPR, [string]>("SELECT * FROM inbox_tracked_prs WHERE id=?").get(id) ?? undefined
  );
}

/** A tab's remembered PRs, least recently checked first. A PR never checked comes first of all. */
export function queryTrackedPrsByCheck(
  db: Database,
  tab: InboxTab,
): { id: string; state: string; checked_at_ms: number | null }[] {
  return db
    .query<
      { id: string; state: string; checked_at_ms: number | null },
      [string]
    >(`SELECT id,state,checked_at_ms
      FROM inbox_tracked_prs WHERE view=? ORDER BY coalesce(checked_at_ms,0),id`)
    .all(tab);
}

/** A tab's remembered PRs that aren't automatically archived. */
export function queryUnarchivedTrackedIds(db: Database, tab: InboxTab): string[] {
  return db
    .query<{ id: string }, [string]>(
      "SELECT id FROM inbox_tracked_prs WHERE view=? AND auto_archived_at_ms IS NULL",
    )
    .all(tab)
    .map((row) => row.id);
}

/** Remember a PR in a tab. Reopening clears its automatic archive. */
export function upsertTrackedPr(
  db: Database,
  id: string,
  tab: InboxTab,
  state: TrackedPullRequest["state"],
  closedAtMs: number | null,
  checkedAtMs: number,
): void {
  db.query(`INSERT INTO inbox_tracked_prs (id, view, state, closed_at_ms, checked_at_ms) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET state=excluded.state, closed_at_ms=excluded.closed_at_ms,
      checked_at_ms=excluded.checked_at_ms, auto_archived_at_ms=CASE WHEN excluded.state='OPEN' THEN NULL ELSE inbox_tracked_prs.auto_archived_at_ms END`).run(
    id,
    tab,
    state,
    closedAtMs,
    checkedAtMs,
  );
}

/** Set or clear when the inbox archived a PR on its own. */
export function updateAutoArchived(db: Database, id: string, archivedAtMs: number | null): void {
  db.query("UPDATE inbox_tracked_prs SET auto_archived_at_ms=? WHERE id=?").run(archivedAtMs, id);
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

/** The account whose review attention the PR's row holds. */
export function queryChangesViewer(db: Database, pr: string): string | null | undefined {
  return db
    .query<{ changes_viewer: string | null }, [string]>(
      "SELECT changes_viewer FROM pr_user_state WHERE id=?",
    )
    .get(pr)?.changes_viewer;
}

/** Register the reader, and drop review attention that belonged to another account. */
export function upsertChangesViewer(db: Database, pr: string, viewer: string): void {
  db.query(`INSERT INTO pr_user_state (id,changes_viewer) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET
    new_changes=CASE WHEN changes_viewer=? COLLATE NOCASE THEN new_changes ELSE 0 END,
    last_review_id=CASE WHEN changes_viewer=? COLLATE NOCASE THEN last_review_id ELSE NULL END,
    changes_viewer=excluded.changes_viewer`).run(pr, viewer, viewer, viewer);
}

/** The reader's attention on a PR, or undefined when another account holds it. */
export function queryAttention(db: Database, pr: string, viewer: string): Attention | undefined {
  return (
    db
      .query<Attention, [string, string]>(
        "SELECT * FROM pr_user_state WHERE id=? AND changes_viewer=? COLLATE NOCASE",
      )
      .get(pr, viewer) ?? undefined
  );
}

/** The reader's attention, with the state of the review it follows. */
export function queryAttentionWithReview(
  db: Database,
  pr: string,
  viewer: string,
): (Attention & { state: string | null }) | undefined {
  return (
    db
      .query<
        Attention & { state: string | null },
        [string, string]
      >(`SELECT s.new_changes,s.changes_version,s.last_review_id,r.state
    FROM pr_user_state s LEFT JOIN pr_reviews r ON r.id=s.last_review_id WHERE s.id=? AND s.changes_viewer=? COLLATE NOCASE`)
      .get(pr, viewer) ?? undefined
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
  viewer: string,
): { submitted_at: string | null } | undefined {
  return (
    db
      .query<
        { submitted_at: string | null },
        [string, string]
      >(`SELECT r.submitted_at FROM pr_user_state s
    JOIN pr_reviews r ON r.id=s.last_review_id WHERE s.id=? AND s.changes_viewer=? COLLATE NOCASE
      AND s.new_changes=0 AND r.state IN ('COMMENTED','CHANGES_REQUESTED') AND r.remote_deleted_at IS NULL`)
      .get(pr, viewer) ?? undefined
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

/** Mark the PR's new changes reviewed. */
export function updateNewChangesCleared(db: Database, pr: string): void {
  db.query("UPDATE pr_user_state SET new_changes=0 WHERE id=?").run(pr);
}
