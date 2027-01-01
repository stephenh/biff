import type { Database } from "bun:sqlite";
import type { ReviewThread } from "../../shared/discussions/discussion";
import type { ReviewId } from "../../shared/reviews/reviews";

/** Where a thread shows in the current comparison, and whether its anchor matched there. */
export interface ThreadAttachmentRow {
  path: string;
  side: "LEFT" | "RIGHT";
  line: number;
  end_line: number;
  commit_id: string;
  base_commit_id: string;
  matched: number;
}

/** The thread's attachment to the current comparison, if any. */
export function queryAttachment(db: Database, threadId: string): ThreadAttachmentRow | undefined {
  return (
    db
      .query<ThreadAttachmentRow, [string]>("SELECT * FROM thread_attachments WHERE thread_id=?")
      .get(threadId) ?? undefined
  );
}

/**
 * Save the thread's attachment, or remove it when there is none.
 *
 * It upserts the attachment, or deletes it when `value` is undefined.
 */
export function storeAttachment(
  db: Database,
  threadId: string,
  value: ReviewThread["attachment"],
): void {
  if (!value) {
    db.query("DELETE FROM thread_attachments WHERE thread_id=?").run(threadId);
    return;
  }
  db.query(`INSERT INTO thread_attachments (thread_id,path,side,line,end_line,commit_id,base_commit_id,matched) VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT(thread_id) DO UPDATE SET path=excluded.path,side=excluded.side,line=excluded.line,end_line=excluded.end_line,commit_id=excluded.commit_id,base_commit_id=excluded.base_commit_id,matched=excluded.matched`).run(
    threadId,
    value.path,
    value.side,
    value.line,
    value.endLine,
    value.commitId,
    value.baseCommitId,
    Number(value.matched),
  );
}

/** The current attachment of each of the review's threads, by thread ID. */
export function queryAttachmentsByThread(
  db: Database,
  reviewId: ReviewId,
): Map<string, ThreadAttachmentRow> {
  return new Map(
    db
      .query<
        ThreadAttachmentRow & { thread_id: string },
        [string]
      >(`SELECT a.* FROM thread_attachments a
      JOIN review_threads t ON t.id=a.thread_id WHERE t.review_id=?`)
      .all(reviewId)
      .map((row) => [row.thread_id, row]),
  );
}
