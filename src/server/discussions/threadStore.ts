import type { Database } from "bun:sqlite";
import type { ReviewMessage, ReviewThread } from "../../shared/discussions/discussion";
import type { ReviewId } from "../../shared/types";

export interface ThreadRow {
  id: string;
  kind: ReviewThread["kind"] | null;
  discarded: number;
  resolved: number;
  human_sequence: number;
}

export interface MessageRow {
  id: string;
  author: ReviewMessage["author"];
  login: string | null;
  body: string;
  created_at: string;
  sequence: number;
  github_pr: string | null;
  github_id: number | null;
  github_url: string | null;
  published_at: string | null;
  remote_deleted_at: string | null;
}

/** A flagged thread as the follow-up list shows it: its GitHub identity, a label, and where it sits. */
export interface FlaggedThreadRow {
  id: string;
  kind: string | null;
  thread_key: string | null;
  github_id: number | null;
  label: string | null;
  path: string;
  side: "LEFT" | "RIGHT";
  line: number;
}

/**
 * The review's diff threads: anchored, with at least one live message.
 *
 * General conversations and threads imported without an anchor share these tables, but they
 * aren't line comments or drafts, so this skips them. It also skips a flagged thread whose anchor
 * is saved but whose messages haven't arrived yet.
 */
export function queryAnchoredThreadRows(db: Database, review: ReviewId): ThreadRow[] {
  return db
    .query<
      ThreadRow,
      [string]
    >(`SELECT * FROM review_threads WHERE review_id=? AND EXISTS (SELECT 1 FROM thread_anchors WHERE thread_id=review_threads.id)
      AND EXISTS (SELECT 1 FROM review_messages WHERE thread_id=review_threads.id AND remote_deleted_at IS NULL) ORDER BY rowid`)
    .all(review);
}

/** Whether a saved thread is resolved, or undefined for a new thread. */
export function queryThreadResolved(db: Database, threadId: string): boolean | undefined {
  const row = db
    .query<{ resolved: number }, [string]>("SELECT resolved FROM review_threads WHERE id=?")
    .get(threadId);
  return row ? Boolean(row.resolved) : undefined;
}

/** The review a thread belongs to, or undefined when no thread has this ID. */
export function queryThreadReviewId(db: Database, threadId: string): string | undefined {
  return (
    db
      .query<{ review_id: string }, [string]>("SELECT review_id FROM review_threads WHERE id=?")
      .get(threadId)?.review_id ?? undefined
  );
}

/** A local thread of the review by its ID, or undefined when the review has no such thread. */
export function queryLocalThreadId(
  db: Database,
  review: ReviewId,
  threadId: string,
): string | undefined {
  return (
    db
      .query<{ id: string }, [string, string]>(
        "SELECT id FROM review_threads WHERE review_id=? AND id=?",
      )
      .get(review, threadId)?.id ?? undefined
  );
}

/** Save a thread's own fields. `changedAtMs` stamps a resolution change, so an import can't overwrite it. */
export function upsertThreadRow(
  db: Database,
  review: ReviewId,
  thread: ReviewThread,
  changedAtMs: number | null,
): void {
  db.query(`INSERT INTO review_threads (id,review_id,kind,discarded,resolved,human_sequence,biff_changed_at_ms) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET review_id=excluded.review_id,kind=excluded.kind,discarded=excluded.discarded,resolved=excluded.resolved,human_sequence=excluded.human_sequence,
      biff_changed_at_ms=COALESCE(excluded.biff_changed_at_ms,review_threads.biff_changed_at_ms)`).run(
    thread.id,
    review,
    thread.kind ?? null,
    Number(Boolean(thread.discarded)),
    Number(thread.resolved),
    thread.humanSequence,
    changedAtMs,
  );
}

/** Every message of a thread, including tombstones. */
export function queryMessageRows(db: Database, threadId: string): MessageRow[] {
  return db
    .query<MessageRow, [string]>("SELECT * FROM review_messages WHERE thread_id=?")
    .all(threadId);
}

/** A thread's live messages in order. */
export function queryLiveMessageRows(db: Database, threadId: string): MessageRow[] {
  return db
    .query<MessageRow, [string]>(
      "SELECT * FROM review_messages WHERE thread_id=? AND remote_deleted_at IS NULL ORDER BY sequence",
    )
    .all(threadId);
}

/** Save a message. `changedAtMs` stamps a new, edited or published message, so an import can't overwrite it. */
export function upsertMessage(
  db: Database,
  threadId: string,
  message: ReviewMessage,
  changedAtMs: number | null,
): void {
  db.query(`INSERT INTO review_messages (id,thread_id,author,login,body,created_at,sequence,github_pr,github_id,github_url,published_at,biff_changed_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET thread_id=excluded.thread_id,author=excluded.author,login=excluded.login,body=excluded.body,sequence=excluded.sequence,
      github_pr=excluded.github_pr,github_id=excluded.github_id,github_url=excluded.github_url,published_at=excluded.published_at,
      biff_changed_at_ms=COALESCE(excluded.biff_changed_at_ms,review_messages.biff_changed_at_ms)`).run(
    message.id,
    threadId,
    message.author,
    message.login ?? null,
    message.body,
    message.createdAt,
    message.sequence,
    message.published?.pr ?? null,
    message.published?.id ?? null,
    message.published?.url ?? null,
    message.published?.publishedAt ?? null,
    changedAtMs,
  );
}

/** Delete one message that was never published. */
export function deleteMessage(db: Database, messageId: string): void {
  db.query("DELETE FROM review_messages WHERE id=?").run(messageId);
}

/** Mark one published message deleted, keeping its GitHub identity. */
export function updateMessageDeleted(db: Database, messageId: string, now: number): void {
  tombstone(db, "id=?", messageId, now);
}

/**
 * Remove a deleted thread's messages: local ones go, published ones stay as tombstones.
 *
 * It deletes the unpublished messages, marks the published ones deleted, and clears the thread's
 * flag. Then it deletes the thread unless tombstones remain. Readers no longer list it either way,
 * because it has no live message.
 */
export function storeDeletedThread(
  db: Database,
  review: ReviewId,
  threadId: string,
  now: number,
): void {
  db.query("DELETE FROM review_messages WHERE thread_id=? AND github_id IS NULL").run(threadId);
  tombstone(db, "thread_id=?", threadId, now);
  db.query("UPDATE review_threads SET follow_up=0 WHERE id=?").run(threadId);
  db.query(`DELETE FROM review_threads WHERE id=? AND review_id=?
      AND NOT EXISTS (SELECT 1 FROM review_messages WHERE thread_id=review_threads.id)`).run(
    threadId,
    review,
  );
}

/**
 * Move `from`'s threads to `to` when two reviews merge.
 *
 * That includes general conversations and threads imported without an anchor.
 */
export function updateMergedThreads(db: Database, from: ReviewId, to: ReviewId): void {
  db.query("UPDATE review_threads SET review_id=? WHERE review_id=?").run(to, from);
}

/**
 * The local thread holding a GitHub inline thread in this review, found by its root comment's ID.
 *
 * An imported thread is found by its root message. A thread created before its messages arrived, such as
 * one a follow-up flag created, has only its `inline:<root ID>` key.
 */
export function queryGitHubThread(
  db: Database,
  review: ReviewId,
  rootId: number,
): string | undefined {
  return db
    .query<{ id: string }, [string, number, string]>(
      `SELECT t.id FROM review_threads t WHERE t.review_id=? AND
      (EXISTS (SELECT 1 FROM review_messages m WHERE m.thread_id=t.id AND m.github_kind='inline_comment' AND m.github_id=?) OR t.thread_key=?) LIMIT 1`,
    )
    .get(review, rootId, `inline:${rootId}`)?.id;
}

/** Create an empty local thread for a GitHub discussion; `key` is `inline:<root ID>`, `general`, or null. */
export function insertGitHubThread(
  db: Database,
  review: ReviewId,
  kind: "inline" | "general",
  key: string | null,
): string {
  const id = crypto.randomUUID();
  db.query(
    "INSERT INTO review_threads (id,review_id,kind,resolved,human_sequence,discussion_kind,thread_key) VALUES (?,?,'github',0,0,?,?)",
  ).run(id, review, kind, key);
  return id;
}

/** Flag or unflag a whole thread. */
export function updateThreadFollowUp(db: Database, threadId: string, enabled: boolean): void {
  db.query("UPDATE review_threads SET follow_up=? WHERE id=?").run(Number(enabled), threadId);
}

/** The review's flagged threads, with the label and location the follow-up list shows. */
export function queryFlaggedThreads(db: Database, reviewId: ReviewId): FlaggedThreadRow[] {
  return db
    .query<FlaggedThreadRow, [string]>(`SELECT t.id,t.kind,t.thread_key,
    (SELECT github_id FROM review_messages WHERE thread_id=t.id AND github_kind='inline_comment' ORDER BY sequence,rowid LIMIT 1) AS github_id,
    COALESCE((SELECT body FROM review_messages WHERE thread_id=t.id AND remote_deleted_at IS NULL ORDER BY sequence,rowid LIMIT 1),a.excerpt) AS label,
    COALESCE(p.path,a.path) AS path,COALESCE(p.side,a.side) AS side,COALESCE(p.line,a.line) AS line
    FROM review_threads t JOIN thread_anchors a ON a.id=(SELECT max(id) FROM thread_anchors WHERE thread_id=t.id)
    LEFT JOIN thread_attachments p ON p.thread_id=t.id WHERE t.review_id=? AND t.follow_up=1 ORDER BY t.rowid`)
    .all(reviewId);
}

/** When Biff last changed the review's inline message with this GitHub ID, or undefined. */
export function queryInlineMessageChangedAt(
  db: Database,
  reviewId: ReviewId,
  githubId: number,
): number | null | undefined {
  return db
    .query<{ biff_changed_at_ms: number | null }, [string, number]>(
      `SELECT m.biff_changed_at_ms FROM review_messages m JOIN review_threads t ON t.id=m.thread_id
        WHERE t.review_id=? AND m.github_kind='inline_comment' AND m.github_id=?`,
    )
    .get(reviewId, githubId)?.biff_changed_at_ms;
}

/**
 * Mark the published, live messages that `where` selects as deleted, stamped at `now`.
 *
 * I.e. `tombstone(db, "id=?", messageId, now)` deletes one message, keeping its GitHub identity.
 */
function tombstone(db: Database, where: string, value: string, now: number): void {
  db.query(`UPDATE review_messages SET remote_deleted_at=?,biff_changed_at_ms=?
    WHERE ${where} AND github_id IS NOT NULL AND remote_deleted_at IS NULL`).run(
    new Date(now).toISOString(),
    now,
    value,
  );
}
