import type { Database } from "bun:sqlite";

/** The PRs that a tab's last refresh listed, by the queue's ID. */
export function queryQueuedPrIds(db: Database, queueId: number): string[] {
  return db
    .query<{ pr_id: string }, [number]>(
      "SELECT pr_id FROM inbox_queue_prs WHERE queue_id=? ORDER BY pr_id",
    )
    .all(queueId)
    .map((row) => row.pr_id);
}

/** Delete the previous listing and insert only PRs that Biff has saved. */
export function storeQueuePrs(db: Database, queueId: number, ids: Iterable<string>): void {
  db.query("DELETE FROM inbox_queue_prs WHERE queue_id=?").run(queueId);
  const add = db.query(
    "INSERT INTO inbox_queue_prs (queue_id, pr_id) SELECT ?, id FROM prs WHERE id=?",
  );
  for (const id of ids) add.run(queueId, id);
}
