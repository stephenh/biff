import type { Database } from "bun:sqlite";
import type { ReviewThread } from "../../shared/discussions/discussion";
import type { GitHubComment } from "../../shared/discussions/githubComments";
import type { ReviewId } from "../../shared/reviews/reviews";

export interface ReviewThreadRow {
  id: string;
  kind: ReviewThread["kind"];
  insight_kind: ReviewThread["insightKind"] | null;
  discarded: number;
  resolved: number;
  human_change_version: number;
}

/** A flagged thread as the follow-up list shows it: its GitHub identity, a label, and where it sits. */
export interface FlaggedThreadRow {
  id: string;
  kind: ReviewThread["kind"];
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
export function queryAnchoredThreadRows(db: Database, review: ReviewId): ReviewThreadRow[] {
  return db
    .query<
      ReviewThreadRow,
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

/** A thread of the review by its ID, or undefined when the review has no such thread. */
export function queryThreadId(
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

/**
 * Save a thread's own fields. `changedAtMs` records when Biff changed the resolution.
 * Pass null for a new thread or an unchanged resolution to leave any existing stamp intact.
 */
export function upsertThreadRow(
  db: Database,
  review: ReviewId,
  thread: ReviewThread,
  changedAtMs: number | null,
): void {
  db.query(`INSERT INTO review_threads (id,review_id,kind,insight_kind,discarded,resolved,human_change_version,biff_changed_at_ms) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET review_id=excluded.review_id,kind=excluded.kind,discarded=excluded.discarded,resolved=excluded.resolved,human_change_version=excluded.human_change_version,
      biff_changed_at_ms=COALESCE(excluded.biff_changed_at_ms,review_threads.biff_changed_at_ms)`).run(
    thread.id,
    review,
    thread.kind,
    thread.insightKind ?? null,
    Number(Boolean(thread.discarded)),
    Number(thread.resolved),
    thread.humanChangeVersion,
    changedAtMs,
  );
}

/** Delete the thread only if it holds no messages, including tombstones. */
export function deleteEmptyThread(db: Database, review: ReviewId, threadId: string): void {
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
 * The thread holding a GitHub inline thread in this review, found by its root comment's ID.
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

/**
 * Create an empty `github` thread for a GitHub discussion.
 *
 * `key` is `inline:<root ID>`, `general`, or null.
 */
export function insertGitHubThread(
  db: Database,
  review: ReviewId,
  kind: "inline" | "general",
  key: string | null,
): string {
  const id = crypto.randomUUID();
  db.query(
    "INSERT INTO review_threads (id,review_id,kind,resolved,human_change_version,discussion_kind,thread_key) VALUES (?,?,'github',0,0,?,?)",
  ).run(id, review, kind, key);
  return id;
}

/** Flag or unflag a whole thread. */
export function updateThreadFollowUp(db: Database, threadId: string, enabled: boolean): void {
  db.query("UPDATE review_threads SET follow_up=? WHERE id=?").run(Number(enabled), threadId);
}

/** The review's flagged threads, with the label and location the follow-up list shows. */
export function queryFlaggedThreads(db: Database, reviewId: ReviewId): FlaggedThreadRow[] {
  // A reader can flag a GitHub thread before Biff imports its messages or attaches it to the diff.
  // The latest anchor supplies the label when the thread lacks a live message and the position
  // when it lacks an attachment, so the follow-up list can show the flag immediately.
  return db
    .query<FlaggedThreadRow, [string]>(`SELECT t.id,t.kind,t.thread_key,
    (SELECT github_id FROM review_messages WHERE thread_id=t.id AND github_kind='inline_comment' ORDER BY sequence,rowid LIMIT 1) AS github_id,
    COALESCE((SELECT body FROM review_messages WHERE thread_id=t.id AND remote_deleted_at IS NULL ORDER BY sequence,rowid LIMIT 1),a.excerpt) AS label,
    COALESCE(p.path,a.path) AS path,COALESCE(p.side,a.side) AS side,COALESCE(p.line,a.line) AS line
    FROM review_threads t JOIN thread_anchors a ON a.id=(SELECT max(id) FROM thread_anchors WHERE thread_id=t.id)
    LEFT JOIN thread_attachments p ON p.thread_id=t.id WHERE t.review_id=? AND t.follow_up=1 ORDER BY t.rowid`)
    .all(reviewId);
}

/**
 * Save the resolution GitHub confirmed at `at`.
 * Imports that started at or before this stamp skip the resolution because they may have read
 * the old value. Later imports can pick up subsequent changes on GitHub.
 */
export function updateGitHubResolution(
  db: Database,
  pr: string,
  thread: NonNullable<GitHubComment["reviewThread"]>,
  at: number,
): void {
  db.query(
    "UPDATE review_threads SET resolved=?,github_thread=?,biff_changed_at_ms=? WHERE id IN (SELECT thread_id FROM review_messages WHERE github_pr=?) AND json_extract(github_thread,'$.id')=?",
  ).run(Number(thread.resolved), JSON.stringify(thread), at, pr, thread.id);
}

/** The thread holding the PR's message with this GitHub kind and ID. */
export function queryGitHubMessageThread(
  db: Database,
  pr: string,
  kind: "issue_comment" | "inline_comment",
  githubId: number,
): string | undefined {
  return (
    db
      .query<
        { id: string },
        [string, string, number]
      >(`SELECT t.id FROM review_threads t JOIN review_messages m ON m.thread_id=t.id
      WHERE m.github_pr=? AND m.github_kind=? AND m.github_id=?`)
      .get(pr, kind, githubId)?.id ?? undefined
  );
}

/** Set the key that names a GitHub thread, such as `inline:<root ID>` or `general`. */
export function updateThreadKey(db: Database, threadId: string, key: string | null): void {
  db.query("UPDATE review_threads SET thread_key=? WHERE id=?").run(key, threadId);
}

/** The review's thread with this key. */
export function queryThreadWithKey(
  db: Database,
  review: ReviewId,
  key: string,
): string | undefined {
  return (
    db
      .query<{ id: string }, [string, string]>(
        "SELECT id FROM review_threads WHERE review_id=? AND thread_key=?",
      )
      .get(review, key)?.id ?? undefined
  );
}

/** Save GitHub's review thread and its resolution on the saved thread; returns whether either changed. */
export function updateGitHubThread(
  db: Database,
  threadId: string,
  reviewThread: { resolved: boolean },
): boolean {
  const json = JSON.stringify(reviewThread);
  const resolved = Number(reviewThread.resolved);
  const result = db
    .query(
      "UPDATE review_threads SET github_thread=?,resolved=? WHERE id=? AND (github_thread IS NOT ? OR resolved<>?)",
    )
    .run(json, resolved, threadId, json, resolved);
  return result.changes > 0;
}
