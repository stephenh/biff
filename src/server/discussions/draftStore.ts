import type { Database } from "bun:sqlite";
import type { ReviewId } from "../../shared/types";

/** A review's pending summary, the browser's edit version, and the commit it was written against. */
export interface DraftState {
  version: number;
  body: string;
  commitId: string;
}

/** Read only the summary and edit version belonging to this review. */
export function queryDraftState(db: Database, review: ReviewId): DraftState | undefined {
  const row = db
    .query<{ version: number; body: string; commit_id: string }, [string]>(
      "SELECT version,body,commit_id FROM review_draft_state WHERE review_id=?",
    )
    .get(review);
  return row ? { version: row.version, body: row.body, commitId: row.commit_id } : undefined;
}

/** Replace the review's summary state. */
export function upsertDraftState(db: Database, review: ReviewId, state: DraftState): void {
  db.query(`INSERT INTO review_draft_state (review_id,version,body,commit_id) VALUES (?,?,?,?)
      ON CONFLICT(review_id) DO UPDATE SET version=excluded.version,body=excluded.body,commit_id=excluded.commit_id`).run(
    review,
    state.version,
    state.body,
    state.commitId,
  );
}

/** Clear the summary if it still holds `sent`, keeping text typed since. */
export function updateSentSummaryCleared(db: Database, review: ReviewId, sent: string): void {
  db.query(
    "UPDATE review_draft_state SET body=CASE WHEN body=? THEN '' ELSE body END WHERE review_id=?",
  ).run(sent, review);
}

/** Record a publication once. Returns false when it was already recorded. */
export function insertPublicationReceipt(
  db: Database,
  review: ReviewId,
  publicationId: number,
): boolean {
  const inserted = db
    .query(
      "INSERT INTO review_draft_receipts (review_id,kind,token) VALUES (?,'publication',?) ON CONFLICT DO NOTHING",
    )
    .run(review, String(publicationId));
  return inserted.changes > 0;
}

/**
 * Move `from`'s draft to `to` when two reviews merge.
 *
 * It upserts `from`'s summary onto `to`, and inserts the publication receipts `to` lacks.
 */
export function storeMergedDraft(db: Database, from: ReviewId, to: ReviewId): void {
  // When both reviews have a draft, `from`'s replaces `to`'s. When only `to` has
  // one, nothing is inserted and it stays. Draft receipts are a union.
  db.query(`INSERT INTO review_draft_state (review_id,version,body,commit_id) SELECT ?,version,body,commit_id FROM review_draft_state WHERE review_id=?
    ON CONFLICT(review_id) DO UPDATE SET version=excluded.version,body=excluded.body,commit_id=excluded.commit_id`).run(
    to,
    from,
  );
  db.query(
    `INSERT INTO review_draft_receipts (review_id,kind,token) SELECT ?,kind,token FROM review_draft_receipts WHERE review_id=? ON CONFLICT DO NOTHING`,
  ).run(to, from);
}
