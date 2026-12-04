import type { Database } from "bun:sqlite";
import type { Storage } from "./storage";
import type { ViewedFiles } from "../shared/types";
import { findReview, type ReviewId } from "./reviewStore";
import { logicalHunk, needsPrComparison } from "./logicalHunks";
import type { ChangeIdentity } from "../shared/progress";
import { currentReconciliation, type HunkReconciliation } from "./reconciliation";
export interface ViewedSync {
  head: string;
  base: string | null;
  ready: boolean;
  error?: string;
  files: { path: string; githubViewed: boolean; desired: boolean; error?: string }[];
}

/** Derive completion from current canonical units; the file row stores only remote receipts. */
function readViewedSync(db: Database, review: ReviewId, path?: string): ViewedSync | undefined {
  const row = db
    .query<
      {
        viewed_sync_head: string | null;
        viewed_sync_base: string | null;
        pr_reconciled_head: string | null;
        pr_reconciled_base: string | null;
        viewed_sync_error: string | null;
      },
      [string]
    >(
      "SELECT viewed_sync_head,viewed_sync_base,pr_reconciled_head,pr_reconciled_base,viewed_sync_error FROM reviews WHERE id=?",
    )
    .get(review);
  if (!row?.viewed_sync_head) return;
  const files = db
    .query<
      { path: string; github_viewed: number; sync_error: string | null; desired: number },
      string[]
    >(`SELECT f.path,f.github_viewed,f.sync_error,
    NOT EXISTS (SELECT 1 FROM logical_hunks h WHERE h.review_id=f.review_id AND h.path=f.path AND h.pr_head=?
      AND h.pr_reviewable=1 AND h.reviewed_at IS NULL) AS desired
    FROM review_files f WHERE f.review_id=? ${path === undefined ? "" : "AND f.path=?"} ORDER BY f.id`)
    .all(row.viewed_sync_head, review, ...(path === undefined ? [] : [path]));
  return {
    head: row.viewed_sync_head,
    base: row.viewed_sync_base,
    ...(row.viewed_sync_error ? { error: row.viewed_sync_error } : {}),
    ready:
      row.viewed_sync_base !== null &&
      row.pr_reconciled_head === row.viewed_sync_head &&
      row.pr_reconciled_base === row.viewed_sync_base,
    files: files.map((file) => ({
      path: file.path,
      githubViewed: Boolean(file.github_viewed),
      desired: Boolean(file.desired),
      ...(file.sync_error ? { error: file.sync_error } : {}),
    })),
  };
}

/** Move the PR's authoritative file receipts before deleting its retired review identity. */
export function mergeViewedSync(db: Database, from: ReviewId, to: ReviewId): void {
  const source = db
    .query<
      {
        viewed_sync_head: string | null;
        viewed_sync_base: string | null;
        viewed_sync_error: string | null;
      },
      [string]
    >("SELECT viewed_sync_head,viewed_sync_base,viewed_sync_error FROM reviews WHERE id=?")
    .get(from);
  if (!source?.viewed_sync_head) return;
  db.query("DELETE FROM review_files WHERE review_id=?").run(to);
  db.query("UPDATE review_files SET review_id=? WHERE review_id=?").run(to, from);
  db.query(
    "UPDATE reviews SET viewed_sync_head=?,viewed_sync_base=?,viewed_sync_error=? WHERE id=?",
  ).run(source.viewed_sync_head, source.viewed_sync_base, source.viewed_sync_error, to);
}

/** File completion is derived from canonical approvals, never separately persisted intent. */
export function viewedSync(storage: Storage, pr: string, path?: string): ViewedSync | undefined {
  const review = findReview(storage.db, pr);
  return review && readViewedSync(storage.db, review.id, path);
}

/** Resume registered PRs without requiring a browser to reopen them. */
export function viewedSyncScopes(storage: Storage): string[] {
  return storage.db
    .query<{ pr: string }, []>(
      "SELECT pr FROM reviews WHERE viewed_sync_head IS NOT NULL AND pr IS NOT NULL",
    )
    .all()
    .map((row) => row.pr);
}

/**
 * Import remote whole-file approvals before exposing any file in a progressive review.
 *
 * Presence and classification still commit with the complete comparison. Recording the
 * head now prevents retries, restarts, and later finalization from reimporting an old
 * Viewed flag over a user's newer unreview action.
 */
export function prepareGitHubViewed(
  storage: Storage,
  pr: string,
  head: string,
  remote: ViewedFiles,
  units: ChangeIdentity[],
  token: HunkReconciliation,
): Promise<boolean> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => {
      const review = findReview(storage.db, pr)?.id;
      if (!review || !currentReconciliation(storage, review, "pr", token)) return false;
      if (viewedSync(storage, pr)?.head === head) return true;
      for (const unit of units) {
        const id = logicalHunk(storage.db, review, unit);
        if (remote.files[unit.path] === "VIEWED")
          storage.db
            .query(
              "UPDATE logical_hunks SET reviewed_head=?,reviewed_at=? WHERE id=? AND reviewed_at IS NULL AND unreviewed_at_ms IS NULL",
            )
            .run(head, new Date().toISOString(), id);
      }
      storage.db
        .query("UPDATE reviews SET viewed_sync_head=?,viewed_sync_base=NULL WHERE id=?")
        .run(head, review);
      return true;
    })(),
  );
}

/**
 * Observe GitHub's flags against an already reconciled comparison.
 *
 * The import skips hunks the reader approved or unreviewed, so an action during the fetch wins. Import
 * only once per head so an old remote Viewed flag cannot overwrite newer local intent during retries
 * or classification upgrades.
 */
export function observeGitHubViewed(
  storage: Storage,
  pr: string,
  head: string,
  base: string,
  remote: ViewedFiles,
  token: HunkReconciliation,
  importRemote: boolean,
): Promise<boolean> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => {
      const db = storage.db;
      const review = findReview(db, pr)?.id;
      if (!review) return false;
      if (
        !currentReconciliation(storage, review, "pr", token) ||
        needsPrComparison(storage, review, head, base)
      ) {
        deferViewedSync(storage, pr, head);
        return false;
      }
      const previous = viewedSync(storage, pr);
      for (const [path, state] of Object.entries(remote.files)) {
        const githubViewed = state === "VIEWED";
        db.query(`INSERT INTO review_files (review_id,path,github_viewed) VALUES (?,?,?)
        ON CONFLICT(review_id,path) DO UPDATE SET github_viewed=excluded.github_viewed,sync_error=NULL`).run(
          review,
          path,
          Number(githubViewed),
        );
        if (importRemote && previous?.head !== head && githubViewed) {
          db.query(`UPDATE logical_hunks SET reviewed_head=?,reviewed_at=?
          WHERE review_id=? AND path=? AND pr_head=? AND pr_reviewable=1 AND reviewed_at IS NULL AND unreviewed_at_ms IS NULL`).run(
            head,
            new Date().toISOString(),
            review,
            path,
            head,
          );
        }
      }
      const paths = new Set(Object.keys(remote.files));
      for (const row of db
        .query<{ id: number; path: string }, [string]>(
          "SELECT id,path FROM review_files WHERE review_id=?",
        )
        .all(review)) {
        if (!paths.has(row.path)) db.query("DELETE FROM review_files WHERE id=?").run(row.id);
      }
      db.query(
        "UPDATE reviews SET pr=?,viewed_sync_head=?,viewed_sync_base=?,viewed_sync_error=NULL WHERE id=?",
      ).run(pr, head, base, review);
      return true;
    })(),
  );
}

/** Interrupted initial observations remain retryable without importing stale remote flags. */
export function deferViewedSync(storage: Storage, pr: string, head: string): void {
  storage.db
    .query(
      "UPDATE reviews SET viewed_sync_head=COALESCE(viewed_sync_head,?),viewed_sync_base=NULL WHERE id=?",
    )
    .run(head, findReview(storage.db, pr)?.id ?? "");
}

/** Save GitHub's confirmed flag only for the comparison that was sent. */
export function saveGitHubViewed(
  storage: Storage,
  pr: string,
  head: string,
  base: string | null,
  path: string,
  githubViewed: boolean | undefined,
  error?: string,
): void {
  storage.db
    .query(`UPDATE review_files SET github_viewed=COALESCE(?,github_viewed),sync_error=?
    WHERE review_id=? AND path=? AND EXISTS (SELECT 1 FROM reviews WHERE id=review_files.review_id AND viewed_sync_head=? AND viewed_sync_base IS ?)`)
    .run(
      githubViewed === undefined ? null : Number(githubViewed),
      error ?? null,
      findReview(storage.db, pr)?.id ?? "",
      path,
      head,
      base,
    );
}

/** Record one PR-wide read failure, or clear it after a successful retry. */
export function failViewedSync(storage: Storage, pr: string, error?: string): void {
  storage.db
    .query("UPDATE reviews SET viewed_sync_error=? WHERE id=?")
    .run(error ?? null, findReview(storage.db, pr)?.id ?? "");
}

/** A write racing a push must not import its accidental Viewed flag at the new head. */
export function invalidateViewedSync(
  storage: Storage,
  pr: string,
  previous: ViewedSync,
  head: string,
): void {
  storage.db
    .query(
      "UPDATE reviews SET viewed_sync_head=?,viewed_sync_base=NULL,viewed_sync_error=NULL WHERE id=? AND viewed_sync_head=? AND viewed_sync_base IS ?",
    )
    .run(head, findReview(storage.db, pr)?.id ?? "", previous.head, previous.base);
}
