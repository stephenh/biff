import type { Database } from "bun:sqlite";
import type { ReviewMessage, ReviewThread } from "../../shared/discussions/discussion";
import type { GitHubComment } from "../../shared/discussions/githubComments";
import type { ReviewId } from "../../shared/reviews/reviews";

export interface ThreadRow {
  id: string;
  kind: ReviewThread["kind"];
  insight_kind: ReviewThread["insightKind"] | null;
  discarded: number;
  resolved: number;
  human_change_version: number;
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

/** Save a thread's own fields. `changedAtMs` stamps a resolution change, so an import can't overwrite it. */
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
  // Client-supplied IDs are global. A pending comment must never take a private message's ID.
  const result = db
    .query(`INSERT INTO review_messages (id,thread_id,author,login,body,created_at,sequence,github_pr,github_id,github_url,published_at,biff_changed_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET author=excluded.author,login=excluded.login,body=excluded.body,sequence=excluded.sequence,
      github_pr=excluded.github_pr,github_id=excluded.github_id,github_url=excluded.github_url,published_at=excluded.published_at,
      biff_changed_at_ms=COALESCE(excluded.biff_changed_at_ms,review_messages.biff_changed_at_ms)
      WHERE review_messages.thread_id=excluded.thread_id`)
    .run(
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
  if (!result.changes) throw new Error("This message belongs to another thread.");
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

/** A published message with its thread's GitHub coordinates and resolution, for the PR conversation. */
export interface GitHubMessageRow {
  github_id: number;
  github_kind: string;
  body: string;
  author: string;
  login: string | null;
  github_url: string | null;
  published_at: string | null;
  github_context: string | null;
  github_thread: string | null;
  resolved: number;
  biff_resolved: number | null;
  thread_id: string;
}

/**
 * The PR's live published messages outside Biff threads, ordered by GitHub ID.
 *
 * When the reader publishes a Biff thread, its messages get GitHub IDs, and the import adds
 * GitHub replies to the same thread. The local discussion already shows those
 * messages, so the conversation leaves them out rather than show the thread twice.
 */
export function queryGitHubMessages(db: Database, pr: string): GitHubMessageRow[] {
  return db
    .query<GitHubMessageRow, [string]>(`SELECT m.*,t.github_thread,t.resolved
      FROM review_messages m JOIN review_threads t ON t.id=m.thread_id
      WHERE m.github_pr=? AND m.github_id IS NOT NULL AND m.remote_deleted_at IS NULL AND t.kind<>'biff'
      ORDER BY m.github_id`)
    .all(pr);
}

/** The PR's live published messages as inbox events: general comments first, then inline, each by GitHub ID. */
export function queryGitHubMessageEvents(
  db: Database,
  pr: string,
): {
  github_id: number;
  github_kind: string;
  login: string;
  published_at: string;
  thread_key: string | null;
}[] {
  return db
    .query<
      {
        github_id: number;
        github_kind: string;
        login: string;
        published_at: string;
        thread_key: string | null;
      },
      [string]
    >(`SELECT m.github_id,m.github_kind,m.login,m.published_at,t.thread_key
      FROM review_messages m JOIN review_threads t ON t.id=m.thread_id
      WHERE m.github_pr=? AND m.github_id IS NOT NULL AND m.remote_deleted_at IS NULL ORDER BY CASE m.github_kind WHEN 'issue_comment' THEN 0 ELSE 1 END,m.github_id`)
    .all(pr);
}

/**
 * The live messages by a coding agent or Claude in the review's Biff threads and AI threads.
 *
 * `thread` is the thread's `thread_key` once GitHub has the thread, such as `inline:<root ID>`, or
 * its ID while it is private.
 */
export function queryAgentMessages(
  db: Database,
  review: ReviewId,
): { id: string; thread: string }[] {
  return db
    .query<
      { id: string; thread: string },
      [string]
    >(`SELECT m.id,COALESCE(t.thread_key,t.id) AS thread
      FROM review_messages m JOIN review_threads t ON t.id=m.thread_id
      WHERE t.review_id=? AND t.kind IN ('biff','insight') AND t.discarded=0
      AND m.author='agent' AND m.remote_deleted_at IS NULL`)
    .all(review);
}

/** Save a resolution GitHub acknowledged, stamped so an import that started earlier keeps it. */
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

/**
 * GitHub's `updated_at` for a published message, as an ISO time. It's null when Biff saved the message
 * without one, and undefined when the PR has no such message.
 */
export function queryGitHubMessageUpdatedAt(
  db: Database,
  pr: string,
  kind: "issue_comment" | "inline_comment",
  githubId: number,
): string | null | undefined {
  return db
    .query<{ updated_at: string | null }, [string, string, number]>(
      `SELECT json_extract(github_context,'$.updated_at') AS updated_at FROM review_messages
      WHERE github_pr=? AND github_kind=? AND github_id=?`,
    )
    .get(pr, kind, githubId)?.updated_at;
}

/** When Biff last changed a published message and its thread, or undefined when the PR has no such message. */
export function queryGitHubMessageStamps(
  db: Database,
  pr: string,
  kind: "issue_comment" | "inline_comment",
  githubId: number,
): { message: number | null; thread: number | null } | undefined {
  return (
    db
      .query<
        { message: number | null; thread: number | null },
        [string, string, number]
      >(`SELECT m.biff_changed_at_ms AS message,t.biff_changed_at_ms AS thread
      FROM review_messages m JOIN review_threads t ON t.id=m.thread_id
      WHERE m.github_pr=? AND m.github_kind=? AND m.github_id=?`)
      .get(pr, kind, githubId) ?? undefined
  );
}

/**
 * Upsert a GitHub comment as a message of `threadId`, with its stripped `body`.
 *
 * `stamp` is Biff's change time, or null to keep the row's stamp. An agent's message keeps its
 * text without the "**Agent:**" heading Biff published it with.
 */
export function upsertGitHubMessage(
  db: Database,
  threadId: string,
  pr: string,
  kind: "issue_comment" | "inline_comment",
  comment: { id: number; user: { login: string }; created_at?: string; html_url: string },
  body: string,
  stamp: number | null,
): void {
  // A new message goes after the thread's existing ones. I.e. a GitHub reply to a thread
  // whose messages have sequences 1 and 2 gets 3. Updates keep their sequence.
  db.query(`INSERT INTO review_messages (id,thread_id,author,login,body,created_at,sequence,github_pr,github_kind,github_id,github_url,published_at,biff_changed_at_ms)
      VALUES (?,?,'user',?,?,?,(SELECT COALESCE(MAX(sequence),0)+1 FROM review_messages WHERE thread_id=?),?,?,?,?,?,?) ON CONFLICT(github_pr,github_kind,github_id) DO UPDATE SET
      thread_id=excluded.thread_id,login=excluded.login,body=CASE WHEN review_messages.author='agent' AND substr(excluded.body,1,12)='**Agent:**\n\n' THEN substr(excluded.body,13) ELSE excluded.body END,
      github_url=excluded.github_url,published_at=excluded.published_at,remote_deleted_at=NULL,
      biff_changed_at_ms=COALESCE(excluded.biff_changed_at_ms,review_messages.biff_changed_at_ms)`).run(
    crypto.randomUUID(),
    threadId,
    comment.user.login,
    body,
    comment.created_at ?? "",
    threadId,
    pr,
    kind,
    comment.id,
    comment.html_url,
    comment.created_at ?? "",
    stamp,
  );
}

/** Save a published message's GitHub-only fields, as JSON. */
export function updateGitHubContext(
  db: Database,
  pr: string,
  kind: "issue_comment" | "inline_comment",
  githubId: number,
  context: string,
): void {
  db.query(
    "UPDATE review_messages SET github_context=? WHERE github_pr=? AND github_kind=? AND github_id=?",
  ).run(context, pr, kind, githubId);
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

/** Whether the PR already has the published inline comment with this GitHub ID. */
export function queryHasInlineMessage(db: Database, pr: string, githubId: number): boolean {
  return Boolean(
    db
      .query(
        "SELECT 1 FROM review_messages WHERE github_pr=? AND github_kind='inline_comment' AND github_id=?",
      )
      .get(pr, githubId),
  );
}

/** A local message of the review that has no GitHub ID yet. */
export function queryUnpublishedMessage(
  db: Database,
  messageId: string,
  review: ReviewId,
): { thread_id: string; author: string; body: string } | undefined {
  return (
    db
      .query<
        { thread_id: string; author: string; body: string },
        [string, string]
      >(`SELECT m.thread_id,m.author,m.body FROM review_messages m JOIN review_threads t ON t.id=m.thread_id
      WHERE m.id=? AND t.review_id=? AND m.github_id IS NULL AND t.kind IN ('biff','pendingReview')`)
      .get(messageId, review) ?? undefined
  );
}

/** Give a local message the GitHub ID of the inline comment it was published as. */
export function updateInlineMessageClaimed(
  db: Database,
  messageId: string,
  pr: string,
  githubId: number,
): void {
  db.query(
    "UPDATE review_messages SET github_pr=?,github_kind='inline_comment',github_id=? WHERE id=?",
  ).run(pr, githubId, messageId);
}

/**
 * Save the reader's resolution of a general comment, including reopening a bot's comment.
 *
 * Bot comments start resolved. Imports from GitHub never change this flag.
 *
 * Returns whether the PR has that comment.
 */
export function updateGitHubCommentResolved(
  db: Database,
  pr: string,
  id: number,
  resolved: boolean,
): boolean {
  const result = db
    .query(`UPDATE review_messages SET biff_resolved=?
      WHERE github_pr=? AND github_kind='issue_comment' AND github_id=? AND remote_deleted_at IS NULL`)
    .run(Number(resolved), pr, id);
  return result.changes > 0;
}

/**
 * Save an edit GitHub accepted, or a deletion when `body` is undefined, before the next import.
 *
 * A deleted message stays as a stamped tombstone, so an import that started earlier can't bring
 * it back.
 */
export function updateGitHubMessage(
  db: Database,
  pr: string,
  id: number,
  kind: "inline" | "general",
  body?: string,
): void {
  const githubKind = kind === "inline" ? "inline_comment" : "issue_comment";
  if (body === undefined)
    db.query(
      "UPDATE review_messages SET remote_deleted_at=?,biff_changed_at_ms=? WHERE github_pr=? AND github_kind=? AND github_id=?",
    ).run(new Date().toISOString(), Date.now(), pr, githubKind, id);
  else
    db.query(
      "UPDATE review_messages SET body=?,biff_changed_at_ms=? WHERE github_pr=? AND github_kind=? AND github_id=?",
    ).run(body, Date.now(), pr, githubKind, id);
}

/**
 * Mark a published message deleted when a complete import didn't return it.
 *
 * A message Biff changed at or after `startedAt` stays. `keys` holds `general:<GitHub ID>` and
 * `inline:<GitHub ID>` for each returned comment. Returns false when it left a message alone.
 */
export function updateMissingMessagesDeleted(
  db: Database,
  pr: string,
  keys: Set<string>,
  startedAt: number,
  at: string,
): boolean {
  let complete = true;
  for (const message of db
    .query<
      { id: string; github_kind: string; github_id: number; biff_changed_at_ms: number | null },
      [string]
    >(
      "SELECT id,github_kind,github_id,biff_changed_at_ms FROM review_messages WHERE github_pr=? AND github_id IS NOT NULL AND remote_deleted_at IS NULL",
    )
    .all(pr)) {
    const key = `${message.github_kind === "issue_comment" ? "general" : "inline"}:${message.github_id}`;
    if (keys.has(key)) continue;
    if ((message.biff_changed_at_ms ?? -1) >= startedAt) complete = false;
    else db.query("UPDATE review_messages SET remote_deleted_at=? WHERE id=?").run(at, message.id);
  }
  return complete;
}
