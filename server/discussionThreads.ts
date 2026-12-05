import type { Database } from "bun:sqlite";
import type { ReviewMessage, ReviewThread, Discussion } from "../shared/discussion";
import type { CommentHunkAnchor } from "../shared/types";
import { findOrCreateLogicalHunk } from "./logicalHunks";
import { perStorage, type Storage } from "./storage";
import { isDeepStrictEqual } from "node:util";
import {
  addCommentReads,
  findOrCreateReviewInTransaction,
  findReview,
  newReviewId,
  ReviewStore,
  type ReviewId,
  type StoredReview,
} from "./reviewStore";

/**
 * A discussion as the server reads it, whose identity carries the review's ReviewId.
 *
 * `humanSequence` is the discussion version of the reader's last change, which wakes attached agents.
 */
export type StoredDiscussion = Discussion & { identity: StoredReview; humanSequence: number };

const listeners = perStorage(() => new Set<() => void>());

interface ThreadRow {
  id: string;
  kind: ReviewThread["kind"] | null;
  discarded: number;
  resolved: number;
  human_sequence: number;
}
interface AnchorRow {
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
interface HunkRow {
  id: string;
  path: string;
  hash: string;
  old_line: number;
  new_line: number;
  duplicate: number;
}
interface MessageRow {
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
  body_known: number;
  remote_deleted_at: string | null;
}
interface AttachmentRow {
  path: string;
  side: "LEFT" | "RIGHT";
  line: number;
  end_line: number;
  commit_id: string;
  base_commit_id: string;
  matched: number;
}

/** Relational discussion storage keeps thread identity independent of snapshots and publication. */
export class DiscussionThreads {
  constructor(private db: Database) {}

  /** Reconstruct the existing discussion contract without exposing SQLite representation to callers. */
  get(review: ReviewId): ReviewThread[] {
    // This API serves anchored diff discussions. General conversations and metadata-only imports
    // live in the same tables but must not be interpreted as line comments or editable drafts.
    // A follow-up can also retain anchor evidence while its message awaits hydration.
    return this.db
      .query<
        ThreadRow,
        [string]
      >(`SELECT * FROM review_threads WHERE review_id=? AND EXISTS (SELECT 1 FROM thread_anchors WHERE thread_id=review_threads.id)
      AND EXISTS (SELECT 1 FROM review_messages WHERE thread_id=review_threads.id AND body_known=1 AND remote_deleted_at IS NULL) ORDER BY rowid`)
      .all(review)
      .map((row) => readThread(this.db, row));
  }

  /**
   * Keep original evidence as history when a person explicitly chooses a different anchor.
   *
   * A logical hunk can be shared, but each anchor retains its own duplicate-disambiguation coordinates and selected range.
   */
  save(review: ReviewId, thread: ReviewThread) {
    // Stamp what an import from GitHub could overwrite: resolution, text, publication and deletion.
    const now = Date.now();
    const stored = this.db
      .query<{ resolved: number }, [string]>("SELECT resolved FROM review_threads WHERE id=?")
      .get(thread.id);
    const resolutionChanged = stored !== null && stored.resolved !== Number(thread.resolved);
    this.db
      .query(`INSERT INTO review_threads (id,review_id,kind,discarded,resolved,human_sequence,biff_changed_at_ms) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET review_id=excluded.review_id,kind=excluded.kind,discarded=excluded.discarded,resolved=excluded.resolved,human_sequence=excluded.human_sequence,
      biff_changed_at_ms=COALESCE(excluded.biff_changed_at_ms,review_threads.biff_changed_at_ms)`)
      .run(
        thread.id,
        review,
        thread.kind ?? null,
        Number(Boolean(thread.discarded)),
        Number(thread.resolved),
        thread.humanSequence,
        resolutionChanged ? now : null,
      );
    const latest = this.db
      .query<AnchorRow, [string]>(
        "SELECT * FROM thread_anchors WHERE thread_id=? ORDER BY id DESC LIMIT 1",
      )
      .get(thread.id);
    const anchor = thread.anchor;
    if (
      !latest ||
      latest.path !== anchor.path ||
      latest.side !== anchor.side ||
      latest.line !== anchor.line ||
      latest.end_line !== anchor.endLine ||
      latest.commit_id !== anchor.commitId ||
      latest.base_commit_id !== (anchor.baseCommitId ?? null)
    ) {
      this.db
        .query(`INSERT INTO thread_anchors (thread_id,hunk_id,path,side,line,end_line,commit_id,base_commit_id,excerpt,file_hash,old_path,line_offset,selected_text,selected_line_count,hunk_old_line,hunk_new_line,hunk_duplicate)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(
          thread.id,
          this.hunk(review, thread.hunk),
          anchor.path,
          anchor.side,
          anchor.line,
          anchor.endLine,
          anchor.commitId,
          anchor.baseCommitId ?? null,
          anchor.excerpt,
          anchor.fileHash ?? null,
          anchor.oldPath ?? null,
          thread.hunk?.offset ?? null,
          thread.hunk?.text ?? null,
          thread.hunk?.lineCount ?? null,
          thread.hunk?.hunk.oldLine ?? null,
          thread.hunk?.hunk.newLine ?? null,
          thread.hunk ? Number(thread.hunk.hunk.duplicate) : null,
        );
    } else if (!latest.hunk_id && thread.hunk) {
      this.db
        .query(
          "UPDATE thread_anchors SET hunk_id=?,line_offset=?,selected_text=?,selected_line_count=?,hunk_old_line=?,hunk_new_line=?,hunk_duplicate=? WHERE id=?",
        )
        .run(
          this.hunk(review, thread.hunk),
          thread.hunk.offset,
          thread.hunk.text,
          thread.hunk.lineCount ?? null,
          thread.hunk.hunk.oldLine,
          thread.hunk.hunk.newLine,
          Number(thread.hunk.hunk.duplicate),
          latest.id,
        );
    }
    if (thread.attachment) {
      const value = thread.attachment;
      this.db
        .query(`INSERT INTO thread_attachments (thread_id,path,side,line,end_line,commit_id,base_commit_id,matched) VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT(thread_id) DO UPDATE SET path=excluded.path,side=excluded.side,line=excluded.line,end_line=excluded.end_line,commit_id=excluded.commit_id,base_commit_id=excluded.base_commit_id,matched=excluded.matched`)
        .run(
          thread.id,
          value.path,
          value.side,
          value.line,
          value.endLine,
          value.commitId,
          value.baseCommitId,
          Number(value.matched),
        );
    } else this.db.query("DELETE FROM thread_attachments WHERE thread_id=?").run(thread.id);
    const messages = new Set(thread.messages.map((message) => message.id));
    const rows = new Map(
      this.db
        .query<MessageRow, [string]>("SELECT * FROM review_messages WHERE thread_id=?")
        .all(thread.id)
        .map((row) => [row.id, row]),
    );
    for (const row of rows.values()) {
      // Metadata-only imports are not editable message text and must survive unrelated draft saves.
      // Tombstones are already deleted, and kept messages are saved below.
      if (row.body_known === 0 || row.remote_deleted_at !== null || messages.has(row.id)) continue;
      // Only a local message is deleted outright. A published one stays as a stamped tombstone,
      // so an import that started before GitHub deleted it cannot bring it back.
      if (row.github_id === null)
        this.db.query("DELETE FROM review_messages WHERE id=?").run(row.id);
      else tombstone(this.db, "id=?", row.id, now);
    }
    for (const message of thread.messages) {
      const row = rows.get(message.id);
      // A new message, an edit, or a publication receipt is newer than what an earlier import read.
      const changed =
        !row || row.body !== message.body || row.github_id !== (message.published?.id ?? null);
      this.db
        .query(`INSERT INTO review_messages (id,thread_id,author,login,body,created_at,sequence,github_pr,github_id,github_url,published_at,biff_changed_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET thread_id=excluded.thread_id,author=excluded.author,login=excluded.login,body=excluded.body,sequence=excluded.sequence,
      github_pr=excluded.github_pr,github_id=excluded.github_id,github_url=excluded.github_url,published_at=excluded.published_at,body_known=1,
      biff_changed_at_ms=COALESCE(excluded.biff_changed_at_ms,review_messages.biff_changed_at_ms)`)
        .run(
          message.id,
          thread.id,
          message.author,
          message.login ?? null,
          message.body,
          message.createdAt,
          message.sequence,
          message.published?.pr ?? null,
          message.published?.id ?? null,
          message.published?.url ?? null,
          message.published?.publishedAt ?? null,
          changed ? now : null,
        );
    }
  }

  /** Unique edits share a logical hunk across moves; duplicate edits retain position-dependent identity. */
  private hunk(review: ReviewId, anchor: CommentHunkAnchor | undefined): string | null {
    if (!anchor) return null;
    return findOrCreateLogicalHunk(this.db, review, anchor.hunk);
  }
}

/**
 * Read one review's discussion, preserving its shared local/PR identity.
 *
 * Reading never creates a review. When the alias has no review yet, such as a PR nobody has
 * opened, the discussion is empty and has no `identity`; the first edit creates the review.
 */
export function readDiscussion(
  storage: Storage,
  alias: string,
): Promise<Omit<StoredDiscussion, "identity"> & { identity?: StoredReview }> {
  return storage.serialize("review", async () => {
    const review = findReview(storage.db, alias);
    return review
      ? discussionOf(storage.db, review)
      : { version: 0, humanSequence: 0, threads: [], commentReads: [] };
  });
}

/**
 * Serialize discussion edits while completing network work outside the SQLite transaction.
 *
 * Only changed threads and read receipts are written. A failed callback never commits a partial
 * discussion or a newly allocated review; identity linking uses the same admission queue.
 */
export async function updateDiscussion(
  storage: Storage,
  alias: string,
  change: (discussion: StoredDiscussion) => void | Promise<void>,
): Promise<StoredDiscussion> {
  let changed = false;
  const result = await storage.serialize("review", async () => {
    const db = storage.db;
    const identity = findReview(db, alias) ?? { id: newReviewId(), closed: false };
    const row = db
      .query<{ discussion_version: number; human_sequence: number }, [string]>(
        "SELECT discussion_version,human_sequence FROM reviews WHERE id=?",
      )
      .get(identity.id);
    const before = new DiscussionThreads(db).get(identity.id);
    const reads = new ReviewStore(db).reads(identity.id);
    // A review this edit allocates has no row yet, so it starts at version 0.
    const humanSequence = row?.human_sequence ?? 0;
    const discussion: StoredDiscussion = {
      identity,
      version: row?.discussion_version ?? 0,
      humanSequence,
      threads: structuredClone(before),
      commentReads: [...reads],
    };
    await change(discussion);
    discussion.commentReads = [...new Set(discussion.commentReads ?? [])];
    // A new human stamp counts as a change even when it is all that changed.
    changed =
      !isDeepStrictEqual(before, discussion.threads) ||
      !isDeepStrictEqual(reads, discussion.commentReads) ||
      discussion.humanSequence !== humanSequence;
    db.transaction(() => {
      // Linking a PR can move the alias to another review while the callback waits on GitHub.
      if (findOrCreateReviewInTransaction(db, alias, identity.id).id !== identity.id)
        throw new Error("This review changed while saving. Retry your changes.");
      saveThreadChanges(db, identity.id, before, discussion.threads);
      const nextReads = new Set(discussion.commentReads);
      for (const key of reads)
        if (!nextReads.has(key))
          db.query("DELETE FROM review_comment_reads WHERE review_id=? AND receipt_key=?").run(
            identity.id,
            key,
          );
      addCommentReads(
        db,
        identity.id,
        [...nextReads].filter((key) => !reads.includes(key)),
      );
      if (changed) {
        db.query(
          "UPDATE reviews SET discussion_version=discussion_version+1,human_sequence=? WHERE id=?",
        ).run(discussion.humanSequence, identity.id);
        discussion.version++;
      }
    })();
    return discussion;
  });
  if (changed) notifyDiscussion(storage);
  return result;
}

/** Persist changed anchored threads only; unanchored imports and general conversations stay untouched. */
export function saveThreadChanges(
  db: Database,
  review: ReviewId,
  before: ReviewThread[],
  after: ReviewThread[],
): void {
  const previous = new Map(before.map((thread) => [thread.id, thread]));
  const retained = new Set(after.map((thread) => thread.id));
  for (const thread of before) {
    if (retained.has(thread.id)) continue;
    // A thread with published messages stays, holding them as tombstones; see `DiscussionThreads.save`.
    // It has no live message left, so readers no longer list it.
    db.query("DELETE FROM review_messages WHERE thread_id=? AND github_id IS NULL").run(thread.id);
    tombstone(db, "thread_id=?", thread.id, Date.now());
    db.query("UPDATE review_threads SET follow_up=0 WHERE id=?").run(thread.id);
    db.query(`DELETE FROM review_threads WHERE id=? AND review_id=?
      AND NOT EXISTS (SELECT 1 FROM review_messages WHERE thread_id=review_threads.id)`).run(
      thread.id,
      review,
    );
  }
  const store = new DiscussionThreads(db);
  for (const thread of after)
    if (!isDeepStrictEqual(previous.get(thread.id), thread)) store.save(review, thread);
}

/** Wake attached agents and browser streams only after durable discussion writes. */
export function notifyDiscussion(storage: Storage): void {
  for (const listener of listeners(storage)) listener();
}

/** All callers sharing a database receive the same committed discussion notifications. */
export function subscribeDiscussion(storage: Storage, listener: () => void): () => void {
  const subscribers = listeners(storage);
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}

/**
 * A new message for a thread; `sequence` orders it among the thread's messages.
 *
 * A client that may retry the append supplies its submission ID as the message's `id`.
 */
export function newMessage(
  author: "user" | "agent",
  body: string,
  sequence: number,
  id: string = crypto.randomUUID(),
): ReviewMessage {
  return { id, author, body, createdAt: new Date().toISOString(), sequence };
}

/**
 * Whether a retried append already saved its message, found by the submission ID used as the message's ID.
 *
 * GitHub publication recovers a lost response the same way: the client's ID is stored with what it
 * created, so a retry finds the earlier success instead of appending again. A reply names its
 * `threadId`; a new thread has no ID yet, so the match must be some thread's first message.
 * An ID that already names a different message is rejected rather than treated as a retry.
 */
export function hasSubmittedMessage(
  threads: ReviewThread[],
  submissionId: string | undefined,
  threadId?: string,
): boolean {
  if (submissionId === undefined) return false;
  const thread = threads.find((entry) =>
    entry.messages.some((message) => message.id === submissionId),
  );
  if (!thread) return false;
  const same =
    threadId === undefined ? thread.messages[0].id === submissionId : thread.id === threadId;
  if (!same) throw new Error("This submission ID belongs to another comment.");
  return true;
}

/**
 * The version an edit inside `updateDiscussion` commits, which stamps the messages it adds or edits.
 *
 * Any change raises `discussion_version` by one, so an edit of a discussion at version 7 commits 8.
 * Stamps grow across the whole review, so they also order each thread's messages.
 */
export function editVersion(discussion: Pick<Discussion, "version">): number {
  return discussion.version + 1;
}

/**
 * Stamp the reader's change with the version this edit commits, so attached agents wake for it.
 *
 * The review keeps the stamp even when the change deletes `thread`, so a deletion wakes agents too.
 * Agent replies don't call this, so they never wake the agent that wrote them.
 */
export function humanChange(discussion: StoredDiscussion, thread?: ReviewThread): void {
  discussion.humanSequence = editVersion(discussion);
  if (thread) thread.humanSequence = discussion.humanSequence;
}

/** Add read receipts to a discussion, keeping each key once. */
export function markRead(discussion: Pick<Discussion, "commentReads">, keys: string[]): void {
  discussion.commentReads = [...new Set([...(discussion.commentReads ?? []), ...keys])];
}

/**
 * The local thread holding a GitHub inline thread in this review, found by its root comment's ID.
 *
 * An imported thread is found by its root message. A thread created before its messages arrived, such as
 * one a follow-up flag created, has only its `inline:<root ID>` key.
 */
export function findGitHubThread(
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
export function createGitHubThread(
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

/**
 * Project stable thread/message identity together with the latest chosen anchor and current attachment.
 *
 * Anchor evidence keeps its own duplicate coordinates even when another thread shares the logical hunk.
 */
function readThread(db: Database, row: ThreadRow): ReviewThread {
  const anchor = db
    .query<AnchorRow, [string]>(
      "SELECT * FROM thread_anchors WHERE thread_id=? ORDER BY id DESC LIMIT 1",
    )
    .get(row.id)!;
  const hunk = anchor.hunk_id
    ? db.query<HunkRow, [string]>("SELECT * FROM logical_hunks WHERE id=?").get(anchor.hunk_id)
    : undefined;
  const attachment = db
    .query<AttachmentRow, [string]>("SELECT * FROM thread_attachments WHERE thread_id=?")
    .get(row.id);

  return {
    id: row.id,
    ...(row.kind ? { kind: row.kind } : {}),
    ...(row.discarded ? { discarded: true } : {}),
    resolved: Boolean(row.resolved),
    humanSequence: row.human_sequence,
    anchor: {
      path: anchor.path,
      side: anchor.side,
      line: anchor.line,
      endLine: anchor.end_line,
      commitId: anchor.commit_id,
      excerpt: anchor.excerpt,
      ...(anchor.base_commit_id ? { baseCommitId: anchor.base_commit_id } : {}),
      ...(anchor.file_hash ? { fileHash: anchor.file_hash } : {}),
      ...(anchor.old_path ? { oldPath: anchor.old_path } : {}),
    },
    ...(hunk
      ? {
          hunk: {
            hunk: {
              path: hunk.path,
              hash: hunk.hash,
              oldLine: anchor.hunk_old_line!,
              newLine: anchor.hunk_new_line!,
              duplicate: Boolean(anchor.hunk_duplicate),
            },
            offset: anchor.line_offset!,
            text: anchor.selected_text!,
            ...(anchor.selected_line_count && anchor.selected_line_count > 1
              ? { lineCount: anchor.selected_line_count }
              : {}),
          },
        }
      : {}),
    ...(attachment
      ? {
          attachment: {
            path: attachment.path,
            side: attachment.side,
            line: attachment.line,
            endLine: attachment.end_line,
            commitId: attachment.commit_id,
            baseCommitId: attachment.base_commit_id,
            matched: Boolean(attachment.matched),
          },
        }
      : {}),
    messages: db
      .query<MessageRow, [string]>(
        "SELECT * FROM review_messages WHERE thread_id=? AND remote_deleted_at IS NULL ORDER BY sequence",
      )
      .all(row.id)
      .filter((message) => message.body_known !== 0)
      .map(messageFromRow),
  };
}

/**
 * Mark the published, live messages that `where` selects as deleted, stamped at `now`.
 *
 * I.e. `tombstone(db, "id=?", messageId, now)` deletes one message, keeping its GitHub identity.
 */
function tombstone(db: Database, where: string, value: string, now: number): void {
  db.query(`UPDATE review_messages SET remote_deleted_at=?,biff_changed_at_ms=?
    WHERE ${where} AND github_id IS NOT NULL AND remote_deleted_at IS NULL AND body_known=1`).run(
    new Date(now).toISOString(),
    now,
    value,
  );
}

/** Publication receipts belong to the message, never to its current attachment. */
function messageFromRow(row: MessageRow): ReviewMessage {
  return {
    id: row.id,
    author: row.author,
    body: row.body,
    createdAt: row.created_at,
    sequence: row.sequence,
    ...(row.login ? { login: row.login } : {}),
    ...(row.github_id !== null
      ? {
          published: {
            pr: row.github_pr!,
            id: row.github_id,
            url: row.github_url!,
            publishedAt: row.published_at!,
          },
        }
      : {}),
  };
}

/** One review's threads, read receipts, and version. */
function discussionOf(db: Database, identity: StoredReview): StoredDiscussion {
  const row = db
    .query<{ discussion_version: number; human_sequence: number }, [string]>(
      "SELECT discussion_version,human_sequence FROM reviews WHERE id=?",
    )
    .get(identity.id)!;
  return {
    identity,
    version: row.discussion_version,
    humanSequence: row.human_sequence,
    threads: new DiscussionThreads(db).get(identity.id),
    commentReads: new ReviewStore(db).reads(identity.id),
  };
}
