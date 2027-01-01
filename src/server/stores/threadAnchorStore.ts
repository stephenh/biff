import type { Database } from "bun:sqlite";
import type { ReviewThread, CommentHunkAnchor } from "../../shared/discussions/discussion";
import type { ThreadFollowUp } from "../../shared/progress/followUps";

/** One anchor a thread was placed at. A thread keeps every anchor; the latest is current. */
export interface ThreadAnchorRow {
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

/** The thread's current anchor, or undefined when it has none yet. */
export function queryLatestAnchor(db: Database, threadId: string): ThreadAnchorRow | undefined {
  return (
    db
      .query<ThreadAnchorRow, [string]>(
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
