import type { Database } from "bun:sqlite";
import type { ReviewMessage, ReviewThread } from "../../shared/discussions/discussion";
import {
  deleteMessage,
  queryLiveMessageRows,
  queryMessageRows,
  updateMessageDeleted,
  upsertMessage,
  type ReviewMessageRow,
} from "../stores/reviewMessageStore";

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

/** Read a thread's messages in order, excluding deleted messages. */
export function readMessages(db: Database, threadId: string): ReviewMessage[] {
  return queryLiveMessageRows(db, threadId).map(messageFromRow);
}

/** Save the thread's messages and use the thread's save time for any message changes. */
export function saveMessages(db: Database, thread: ReviewThread, now: number): void {
  const messages = new Set(thread.messages.map((message) => message.id));
  const rows = new Map(queryMessageRows(db, thread.id).map((row) => [row.id, row]));
  for (const row of rows.values()) {
    // Tombstones are already deleted, and kept messages are saved below.
    if (row.remote_deleted_at !== null || messages.has(row.id)) continue;
    // Only a local message is deleted outright. A published one stays as a stamped tombstone,
    // so an import that started before GitHub deleted it cannot bring it back.
    if (row.github_id === null) deleteMessage(db, row.id);
    else updateMessageDeleted(db, row.id, now);
  }
  for (const message of thread.messages) {
    const row = rows.get(message.id);
    // Stamp only new messages, edits and publication receipts. Stamping an unchanged message
    // would block an import already in progress from applying a newer GitHub edit to it.
    const changed =
      !row || row.body !== message.body || row.github_id !== (message.published?.id ?? null);
    upsertMessage(db, thread.id, message, changed ? now : null);
  }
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
