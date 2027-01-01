import type { Database } from "bun:sqlite";
import type {
  ReviewMessage,
  ReviewThread,
  Discussion,
  CommentHunkAnchor,
} from "../../shared/discussions/discussion";
import { upsertLogicalHunk, queryHunkById } from "../stores/logicalHunkStore";
import { perStorage, type Storage } from "../database/storage";
import { isDeepStrictEqual } from "node:util";
import {
  updateDiscussionVersion,
  queryDiscussionVersion,
  insertReviewIfMissing,
  queryReviewByAlias,
  type StoredReview,
} from "../stores/reviewStore";
import type { ReviewId } from "../../shared/reviews/reviews";
import {
  insertCommentReads,
  queryCommentReads,
  deleteCommentRead,
} from "../stores/reviewCommentReadStore";
import {
  queryAnchoredThreadRows,
  updateThreadFollowUp,
  deleteEmptyThread,
  upsertThreadRow,
  queryThreadResolved,
  type ReviewThreadRow,
} from "../stores/reviewThreadStore";
import {
  deleteMessage,
  storeDeletedThreadMessages,
  queryLiveMessageRows,
  queryMessageRows,
  upsertMessage,
  updateMessageDeleted,
  type ReviewMessageRow,
} from "../stores/reviewMessageStore";
import { insertAnchor, updateAnchorHunk, queryLatestAnchor } from "../stores/threadAnchorStore";
import { queryAttachment, storeAttachment } from "../stores/threadAttachmentStore";
import { newReviewId } from "../reviews/reviews";
import { queryLatestRun, upsertAgentRun } from "../stores/agentRunStore";
import { queryHasOpenSession } from "../stores/agentSessionStore";
import { openCodePrefix, sessionCutoff } from "../../shared/agentSession";

/**
 * A discussion as the server reads it, whose identity carries the review's ReviewId.
 *
 * `humanChangeVersion` is the discussion version of the reader's last change, which wakes attached
 * agents.
 */
export type StoredDiscussion = Discussion & { identity: StoredReview; humanChangeVersion: number };

const listeners = perStorage(() => new Set<() => void>());

/** Reads and saves a review's anchored threads, with their anchors, attachments and messages. */
export class DiscussionThreads {
  constructor(private db: Database) {}

  /**
   * The review's anchored threads, each with its latest anchor, its attachment and its live
   * messages.
   */
  get(review: ReviewId): ReviewThread[] {
    // This API serves anchored diff discussions. General conversations and metadata-only imports
    // live in the same tables but must not be interpreted as line comments or editable drafts.
    // A GitHub thread flagged before Biff imported it is listed too: it has a placeholder anchor
    // and no messages until the import fills them in.
    return queryAnchoredThreadRows(this.db, review).map((row) => readThread(this.db, row));
  }

  /**
   * Save one thread: its row, a new anchor when its location changed, its attachment and messages.
   *
   * Re-anchoring adds an anchor and keeps the old ones as history. Several anchors can point at one
   * hunk row, and each keeps its own coordinates and selected lines. A deleted local message is
   * removed, and a deleted published message stays as a tombstone.
   */
  save(review: ReviewId, thread: ReviewThread) {
    // Stamp what an import from GitHub could overwrite: resolution, text, publication and deletion.
    const now = Date.now();
    const resolved = queryThreadResolved(this.db, thread.id);
    const resolutionChanged = resolved !== undefined && resolved !== thread.resolved;
    upsertThreadRow(this.db, review, thread, resolutionChanged ? now : null);
    const latest = queryLatestAnchor(this.db, thread.id);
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
      insertAnchor(this.db, thread.id, this.hunk(review, thread.hunk), anchor, thread.hunk);
    } else if (!latest.hunk_id && thread.hunk) {
      updateAnchorHunk(this.db, latest.id, this.hunk(review, thread.hunk)!, thread.hunk);
    }
    storeAttachment(this.db, thread.id, thread.attachment);
    const messages = new Set(thread.messages.map((message) => message.id));
    const rows = new Map(queryMessageRows(this.db, thread.id).map((row) => [row.id, row]));
    for (const row of rows.values()) {
      // Tombstones are already deleted, and kept messages are saved below.
      if (row.remote_deleted_at !== null || messages.has(row.id)) continue;
      // Only a local message is deleted outright. A published one stays as a stamped tombstone,
      // so an import that started before GitHub deleted it cannot bring it back.
      if (row.github_id === null) deleteMessage(this.db, row.id);
      else updateMessageDeleted(this.db, row.id, now);
    }
    for (const message of thread.messages) {
      const row = rows.get(message.id);
      // A new message, an edit, or a publication receipt is newer than what an earlier import read.
      const changed =
        !row || row.body !== message.body || row.github_id !== (message.published?.id ?? null);
      upsertMessage(this.db, thread.id, message, changed ? now : null);
    }
    if (thread.run) upsertAgentRun(this.db, thread.id, thread.run);
  }

  /**
   * The ID of the hunk row that matches an anchor's hunk, created if missing; see
   * `upsertLogicalHunk`.
   */
  private hunk(review: ReviewId, anchor: CommentHunkAnchor | undefined): string | null {
    if (!anchor) return null;
    return upsertLogicalHunk(this.db, review, anchor.hunk);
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
    const review = queryReviewByAlias(storage.db, alias);
    return review
      ? discussionOf(storage.db, review)
      : {
          version: 0,
          humanChangeVersion: 0,
          threads: [],
          commentReads: [],
          agentAttached: false,
        };
  });
}

/**
 * Change an alias's discussion in the review queue, and save what changed.
 *
 * `change` is synchronous, so nothing waits on GitHub while it holds the queue. Callers that
 * change GitHub do that first, then save GitHub's answer here. Only changed threads and read
 * receipts are written. A failed change never commits a partial discussion or a newly
 * allocated review.
 */
export async function updateDiscussion(
  storage: Storage,
  alias: string,
  change: (discussion: StoredDiscussion) => undefined,
): Promise<StoredDiscussion> {
  let changed = false;
  const result = await storage.serialize("review", async () => {
    const db = storage.db;
    const identity = queryReviewByAlias(db, alias) ?? { id: newReviewId(), closed: false };
    const row = queryDiscussionVersion(db, identity.id);
    const before = new DiscussionThreads(db).get(identity.id);
    const reads = queryCommentReads(db, identity.id);
    // A review this edit allocates has no row yet, so it starts at version 0.
    const humanChangeVersion = row?.humanChangeVersion ?? 0;
    const discussion: StoredDiscussion = {
      identity,
      version: row?.version ?? 0,
      humanChangeVersion,
      threads: structuredClone(before),
      commentReads: [...reads],
      agentAttached: agentAttached(db, identity.id),
    };
    change(discussion);
    discussion.commentReads = [...new Set(discussion.commentReads ?? [])];
    // A new `humanChangeVersion` counts as a change even when it is all that changed.
    changed =
      !isDeepStrictEqual(before, discussion.threads) ||
      !isDeepStrictEqual(reads, discussion.commentReads) ||
      discussion.humanChangeVersion !== humanChangeVersion;
    db.transaction(() => {
      insertReviewIfMissing(db, alias, identity.id);
      saveThreadChanges(db, identity.id, before, discussion.threads);
      const nextReads = new Set(discussion.commentReads);
      for (const key of reads) if (!nextReads.has(key)) deleteCommentRead(db, identity.id, key);
      insertCommentReads(
        db,
        identity.id,
        [...nextReads].filter((key) => !reads.includes(key)),
      );
      if (changed) {
        updateDiscussionVersion(db, identity.id, discussion.humanChangeVersion);
        discussion.version++;
      }
    })();
    return discussion;
  });
  if (changed) notifyDiscussion(storage);
  return result;
}

/**
 * Save the threads that differ between `before` and `after`, and delete the ones `after` dropped.
 *
 * Only anchored threads are compared, so general conversations and unanchored imports are
 * untouched.
 */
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
    storeDeletedThreadMessages(db, thread.id, Date.now());
    updateThreadFollowUp(db, thread.id, false);
    deleteEmptyThread(db, review, thread.id);
  }
  const store = new DiscussionThreads(db);
  for (const thread of after)
    if (!isDeepStrictEqual(previous.get(thread.id), thread)) store.save(review, thread);
}

/**
 * Wake attached agents and browser streams. Call it after a discussion change commits, or after an
 * agent session starts, refreshes or finishes. Also call it when Biff finds a new head or base for a
 * PR.
 */
export function notifyDiscussion(storage: Storage): void {
  for (const listener of listeners(storage)) listener();
}

/** Call `listener` after each discussion change on this database; returns the unsubscribe. */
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
 * thread. A new thread has no ID yet, so the match must be the first message of the same kind of thread.
 * An ID that already names a different message is rejected rather than treated as a retry.
 */
export function hasSubmittedMessage(
  threads: ReviewThread[],
  submissionId: string | undefined,
  target: "biff" | "insight" | ReviewThread,
): boolean {
  if (submissionId === undefined) return false;
  const thread = threads.find((entry) =>
    entry.messages.some((message) => message.id === submissionId),
  );
  if (!thread) return false;
  const same =
    typeof target === "string"
      ? thread.kind === target && thread.messages[0].id === submissionId
      : thread.id === target.id && thread.messages[0].id !== submissionId;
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
 * Record the version this edit commits as the reader's last change, so attached agents wake for it.
 *
 * The review keeps its `humanChangeVersion` even when the change deletes `thread`, so a deletion
 * wakes agents too.
 * Agent replies don't call this, so they never wake the agent that wrote them.
 */
export function humanChange(discussion: StoredDiscussion, thread?: ReviewThread): void {
  // The author's coding agent must never receive a private question as feedback.
  if (thread?.kind === "insight") return;
  discussion.humanChangeVersion = editVersion(discussion);
  if (thread) thread.humanChangeVersion = discussion.humanChangeVersion;
}

/** Add read receipts to a discussion, keeping each key once. */
export function markRead(discussion: Pick<Discussion, "commentReads">, keys: string[]): void {
  discussion.commentReads = [...new Set([...(discussion.commentReads ?? []), ...keys])];
}

/**
 * One thread as the browser sees it: its latest anchor, its attachment and its live messages.
 *
 * The anchor's hunk takes its coordinates from the anchor, not from the shared hunk row. So two
 * threads on one duplicated edit keep their own positions.
 */
function readThread(db: Database, row: ReviewThreadRow): ReviewThread {
  const anchor = queryLatestAnchor(db, row.id)!;
  const hunk = anchor.hunk_id ? queryHunkById(db, anchor.hunk_id) : undefined;
  const current = queryAttachment(db, row.id);

  return {
    id: row.id,
    kind: row.kind,
    ...(row.insight_kind ? { insightKind: row.insight_kind, run: queryLatestRun(db, row.id) } : {}),
    ...(row.discarded ? { discarded: true } : {}),
    resolved: Boolean(row.resolved),
    humanChangeVersion: row.human_change_version,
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
    ...(current
      ? {
          attachment: {
            path: current.path,
            side: current.side,
            line: current.line,
            endLine: current.end_line,
            commitId: current.commit_id,
            baseCommitId: current.base_commit_id,
            matched: Boolean(current.matched),
          },
        }
      : {}),
    messages: queryLiveMessageRows(db, row.id).map(messageFromRow),
  };
}

/** One saved message. A published message carries GitHub's ID and link as `published`. */
function messageFromRow(row: ReviewMessageRow): ReviewMessage {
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
  const row = queryDiscussionVersion(db, identity.id)!;
  return {
    identity,
    version: row.version,
    humanChangeVersion: row.humanChangeVersion,
    threads: new DiscussionThreads(db).get(identity.id),
    commentReads: queryCommentReads(db, identity.id),
    agentAttached: agentAttached(db, identity.id),
  };
}

/**
 * Whether an OpenCode conversation is attached to the review.
 *
 * Other hosts don't count. Their agents may have stopped waiting without finishing the session, and
 * the reader's comment would then go unanswered.
 */
function agentAttached(db: Database, review: ReviewId): boolean {
  return queryHasOpenSession(db, review, openCodePrefix, sessionCutoff());
}
