import type { Database } from "bun:sqlite";
import type { InboxTab } from "../../shared/prs/inbox/inbox";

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
