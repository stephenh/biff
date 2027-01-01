import type { Database } from "bun:sqlite";
import type { ReviewThread, CommentHunkAnchor } from "../../shared/discussions/discussion";
import type { ReviewId } from "../../shared/reviews/reviews";
import type { ThreadFollowUp } from "../../shared/progress/followUps";

/** One anchor a thread was placed at. A thread keeps every anchor; the latest is current. */
export interface AnchorRow {
  id: number;
  hunk_id: string | null;
  path: string;
  side: "LEFT" | "RIGHT";
  line: number;
  end_line: number;
  commit_id: string;
  base_commit_id: string | null;
  excerpt: string;
  file_hash: string | null;
  old_path: string | null;
  line_offset: number | null;
  selected_text: string | null;
  selected_line_count: number | null;
  hunk_old_line: number | null;
  hunk_new_line: number | null;
  hunk_duplicate: number | null;
}

/** Where a thread shows in the current comparison, and whether its anchor matched there. */
export interface AttachmentRow {
  path: string;
  side: "LEFT" | "RIGHT";
  line: number;
  end_line: number;
  commit_id: string;
  base_commit_id: string;
  matched: number;
}

/** The thread's current anchor, or undefined when it has none yet. */
export function queryLatestAnchor(db: Database, threadId: string): AnchorRow | undefined {
  return (
    db
      .query<AnchorRow, [string]>(
        "SELECT * FROM thread_anchors WHERE thread_id=? ORDER BY id DESC LIMIT 1",
      )
      .get(threadId) ?? undefined
  );
}

/** Add a new current anchor, keeping earlier ones as history. */
export function insertAnchor(
  db: Database,
  threadId: string,
  hunkId: string | null,
  anchor: ReviewThread["anchor"],
  hunk: CommentHunkAnchor | undefined,
): void {
  db.query(`INSERT INTO thread_anchors (thread_id,hunk_id,path,side,line,end_line,commit_id,base_commit_id,excerpt,file_hash,old_path,line_offset,selected_text,selected_line_count,hunk_old_line,hunk_new_line,hunk_duplicate)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    threadId,
    hunkId,
    anchor.path,
    anchor.side,
    anchor.line,
    anchor.endLine,
    anchor.commitId,
    anchor.baseCommitId ?? null,
    anchor.excerpt,
    anchor.fileHash ?? null,
    anchor.oldPath ?? null,
    hunk?.offset ?? null,
    hunk?.text ?? null,
    hunk?.lineCount ?? null,
    hunk?.hunk.oldLine ?? null,
    hunk?.hunk.newLine ?? null,
    hunk ? Number(hunk.hunk.duplicate) : null,
  );
}

/** Give an anchor that had no hunk the hunk and selection it now has. */
export function updateAnchorHunk(
  db: Database,
  anchorId: number,
  hunkId: string,
  hunk: CommentHunkAnchor,
): void {
  db.query(
    "UPDATE thread_anchors SET hunk_id=?,line_offset=?,selected_text=?,selected_line_count=?,hunk_old_line=?,hunk_new_line=?,hunk_duplicate=? WHERE id=?",
  ).run(
    hunkId,
    hunk.offset,
    hunk.text,
    hunk.lineCount ?? null,
    hunk.hunk.oldLine,
    hunk.hunk.newLine,
    Number(hunk.hunk.duplicate),
    anchorId,
  );
}

/** Whether the thread has any anchor. */
export function queryHasAnchor(db: Database, threadId: string): boolean {
  return Boolean(db.query("SELECT id FROM thread_anchors WHERE thread_id=?").get(threadId));
}

/** Anchor a flagged thread whose messages haven't arrived, with the flag's location and label. */
export function insertPlaceholderAnchor(
  db: Database,
  threadId: string,
  location: ThreadFollowUp["location"],
  label: string,
): void {
  db.query(
    "INSERT INTO thread_anchors (thread_id,path,side,line,end_line,commit_id,excerpt) VALUES (?,?,?,?,?,'',?)",
  ).run(threadId, location.path, location.side, location.line, location.line, label);
}

/** When two reviews merge, point the anchors on hunk `from` at hunk `to`, which replaces it. */
export function updateAnchorsToHunk(db: Database, from: string, to: string): void {
  db.query("UPDATE thread_anchors SET hunk_id=? WHERE hunk_id=?").run(to, from);
}

/** The thread's attachment to the current comparison, if any. */
export function queryAttachment(db: Database, threadId: string): AttachmentRow | undefined {
  return (
    db
      .query<AttachmentRow, [string]>("SELECT * FROM thread_attachments WHERE thread_id=?")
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

/** The head and base the review's attachments were last synced to. */
export function queryAttachmentHead(
  db: Database,
  reviewId: ReviewId,
): { head: string; base: string } | undefined {
  return (
    db
      .query<{ head: string; base: string }, [string]>(
        "SELECT head,base FROM thread_attachment_heads WHERE review_id=?",
      )
      .get(reviewId) ?? undefined
  );
}

/** Record the head and base the review's attachments now follow. */
export function upsertAttachmentHead(
  db: Database,
  reviewId: ReviewId,
  head: string,
  base: string,
): void {
  db.query(
    "INSERT INTO thread_attachment_heads VALUES (?,?,?) ON CONFLICT(review_id) DO UPDATE SET head=excluded.head,base=excluded.base",
  ).run(reviewId, head, base);
}

/** The current attachment of each of the review's threads, by thread ID. */
export function queryAttachmentsByThread(
  db: Database,
  reviewId: ReviewId,
): Map<string, AttachmentRow> {
  return new Map(
    db
      .query<AttachmentRow & { thread_id: string }, [string]>(`SELECT a.* FROM thread_attachments a
      JOIN review_threads t ON t.id=a.thread_id WHERE t.review_id=?`)
      .all(reviewId)
      .map((row) => [row.thread_id, row]),
  );
}

/** Anchor an imported GitHub thread at its original coordinates, unless it already has an anchor. */
export function insertGitHubAnchorIfMissing(
  db: Database,
  threadId: string,
  path: string,
  side: "LEFT" | "RIGHT",
  line: number,
  commitId: string,
  excerpt: string,
): void {
  db.query(`INSERT INTO thread_anchors (thread_id,path,side,line,end_line,commit_id,excerpt)
        SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM thread_anchors WHERE thread_id=?)`).run(
    threadId,
    path,
    side,
    line,
    line,
    commitId,
    excerpt,
    threadId,
  );
}
