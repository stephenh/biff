import type { Database } from "bun:sqlite";
import type { ReviewMessage } from "../../shared/discussions/discussion";
import type { ReviewId } from "../../shared/reviews/reviews";

export interface ReviewMessageRow {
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

/** Every message of a thread, including tombstones. */
export function queryMessageRows(db: Database, threadId: string): ReviewMessageRow[] {
  return db
    .query<ReviewMessageRow, [string]>("SELECT * FROM review_messages WHERE thread_id=?")
    .all(threadId);
}

/** A thread's live messages in order. */
export function queryLiveMessageRows(db: Database, threadId: string): ReviewMessageRow[] {
  return db
    .query<ReviewMessageRow, [string]>(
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

/** Delete the thread's unpublished messages and mark its published messages deleted. */
export function storeDeletedThreadMessages(db: Database, threadId: string, now: number): void {
  db.query("DELETE FROM review_messages WHERE thread_id=? AND github_id IS NULL").run(threadId);
  tombstone(db, "thread_id=?", threadId, now);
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
