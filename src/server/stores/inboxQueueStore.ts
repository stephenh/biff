import type { Database } from "bun:sqlite";
import type { InboxTab } from "../../shared/prs/inbox/inbox";

/** One inbox tab's last successful refresh time and latest refresh error. */
export interface InboxQueueRow {
  id: number;
  /** When Biff last saved a successful listing, or zero if every attempt failed. */
  updated_at_ms: number;
  /** The latest attempt's error, or null after a successful refresh. */
  error: string | null;
}

/** One tab's last refresh, or undefined before the first. */
export function queryInboxQueue(db: Database, tab: InboxTab): InboxQueueRow | undefined {
  return (
    db.query<InboxQueueRow, [string]>("SELECT * FROM inbox_queues WHERE queue_view=?").get(tab) ??
    undefined
  );
}

/** Record a successful refresh, clear any previous error and return the queue ID for its new listing. */
export function upsertInboxQueue(db: Database, tab: InboxTab, updatedAtMs: number): number {
  const queue = db
    .query<
      { id: number },
      [string, number]
    >(`INSERT INTO inbox_queues (queue_view, updated_at_ms) VALUES (?, ?)
        ON CONFLICT(queue_view) DO UPDATE SET updated_at_ms=excluded.updated_at_ms, error=NULL RETURNING id`)
    .get(tab, updatedAtMs)!;
  return queue.id;
}

/** Keep the last listing and its timestamp so a failed refresh never makes stale data look fresh. */
export function upsertQueueError(db: Database, tab: InboxTab, error: string): void {
  db.query(
    "INSERT INTO inbox_queues(queue_view, updated_at_ms, error) VALUES (?, 0, ?) ON CONFLICT(queue_view) DO UPDATE SET error=excluded.error",
  ).run(tab, error);
}
