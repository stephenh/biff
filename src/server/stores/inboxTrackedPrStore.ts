import type { Database } from "bun:sqlite";
import type { InboxTab, TrackedPullRequest } from "../../shared/prs/inbox/inbox";

/**
 * A PR the inbox remembers in a tab, whether or not discovery still returns it.
 *
 * GitHub's facts about the PR, such as whether it merged, are on `prs`.
 */
export interface InboxTrackedPrRow {
  id: string;
  /** The column keeps its original name; it holds the inbox tab. */
  view: InboxTab;
  auto_archived_at_ms: number | null;
}

/** The PRs a tab remembers. */
export function queryTrackedPrs(db: Database, tab: InboxTab): InboxTrackedPrRow[] {
  return db
    .query<InboxTrackedPrRow, [string]>("SELECT * FROM inbox_tracked_prs WHERE view=?")
    .all(tab);
}

/** One remembered PR. */
export function queryTrackedPr(db: Database, id: string): InboxTrackedPrRow | undefined {
  return (
    db.query<InboxTrackedPrRow, [string]>("SELECT * FROM inbox_tracked_prs WHERE id=?").get(id) ??
    undefined
  );
}

/**
 * A tab's remembered PRs with their GitHub state, least recently checked first. A PR never
 * checked comes first of all.
 *
 * A PR whose state Biff hasn't saved yet counts as open, so the next refresh reads it. `closed_at_ms` is
 * null while the PR is open.
 */
export function queryTrackedPrsByCheck(
  db: Database,
  tab: InboxTab,
): {
  id: string;
  state: TrackedPullRequest["state"];
  closed_at_ms: number | null;
  checked_at_ms: number | null;
}[] {
  return db
    .query<
      {
        id: string;
        state: TrackedPullRequest["state"];
        closed_at_ms: number | null;
        checked_at_ms: number | null;
      },
      [string]
    >(`SELECT t.id,coalesce(p.state,'OPEN') AS state,p.closed_at_ms,t.checked_at_ms
      FROM inbox_tracked_prs t LEFT JOIN prs p ON p.id=t.id
      WHERE t.view=? ORDER BY coalesce(t.checked_at_ms,0),t.id`)
    .all(tab);
}

/**
 * Remember which tab first found a PR and when Biff last read it from GitHub.
 * Later reads update only the time so another tab's refresh can't move the PR out of its original list.
 */
export function upsertTrackedPr(
  db: Database,
  id: string,
  tab: InboxTab,
  checkedAtMs: number,
): void {
  db.query(`INSERT INTO inbox_tracked_prs (id, view, checked_at_ms) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET checked_at_ms=excluded.checked_at_ms`).run(
    id,
    tab,
    checkedAtMs,
  );
}

/** Set or clear when the inbox archived a PR on its own. */
export function updateAutoArchived(db: Database, id: string, archivedAtMs: number | null): void {
  db.query("UPDATE inbox_tracked_prs SET auto_archived_at_ms=? WHERE id=?").run(archivedAtMs, id);
}
