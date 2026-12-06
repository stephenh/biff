import type { Database } from "bun:sqlite";
import type { PullEvent } from "../../shared/inbox/inbox";
import type { CommentAttachment, Conversation, DiscussionComment } from "../../shared/types";
import type { Storage } from "../database/storage";
import { updateReviewPr, insertReviewIfMissing, queryReviewByAlias } from "../reviews/reviewStore";
import { commentReadsByAlias } from "../discussions/commentReads";
import { publicationMarkerIds, withoutPublicationMarker } from "../github/github";
import {
  updateInlineMessageClaimed,
  insertGitHubThread,
  queryGitHubMessageEvents,
  queryGitHubMessages,
  queryGitHubMessageStamps,
  queryGitHubMessageThread,
  queryHasInlineMessage,
  updateMissingMessagesDeleted,
  updateGitHubContext,
  upsertGitHubMessage,
  updateGitHubThread,
  updateThreadKey,
  queryThreadWithKey,
  queryUnpublishedMessage,
} from "../discussions/threadStore";
import { insertGitHubAnchorIfMissing, queryAttachmentsByThread } from "../discussions/anchorStore";
import {
  updateMissingReviewsDeleted,
  queryReviewChangedSince,
  queryReviewComments,
  queryReviewEvents,
  upsertReview,
  updateConversationRefreshedAt,
} from "./pullRequestStore";
import { newReviewId } from "../reviews/reviews";

/**
 * Import a PR's whole conversation from GitHub: its comments, replies and reviews.
 *
 * Call it only after reading every page; it marks what GitHub didn't return as deleted.
 *
 * `startedAt` is when the import began reading GitHub. A row Biff changed at or after that time is
 * newer than what GitHub sent, so the import neither overwrites it nor marks it deleted. Returns
 * whether it imported every row; callers don't treat a partial import as up to date with GitHub.
 */
export function importConversation(
  db: Database,
  pr: string,
  conversation: Conversation,
  startedAt: number,
): boolean {
  return db.transaction(() => {
    // Each import below runs; `skipped` only remembers whether any of them left a row alone.
    let skipped = false;
    for (const comment of conversation.comments)
      if (!importComment(db, pr, comment, "issue_comment", startedAt)) skipped = true;
    for (const comment of conversation.inline)
      if (!importComment(db, pr, comment, "inline_comment", startedAt)) skipped = true;
    for (const review of conversation.reviews)
      if (!importReview(db, pr, review, startedAt)) skipped = true;
    const keys = new Set([
      ...conversation.comments.map((comment) => `general:${comment.id}`),
      ...conversation.inline.map((comment) => `inline:${comment.id}`),
      ...conversation.reviews.map((review) => `review:${review.id}`),
    ]);
    // Mark remote comments and reviews that this complete import didn't return as deleted.
    // Local drafts and history remain stored. Both run even when the first skips a row.
    const at = new Date().toISOString();
    const messagesComplete = updateMissingMessagesDeleted(db, pr, keys, startedAt, at);
    const reviewsComplete = updateMissingReviewsDeleted(db, pr, keys, startedAt, at);
    if (!messagesComplete || !reviewsComplete) skipped = true;
    updateConversationRefreshedAt(db, pr, Date.now());
    return !skipped;
  })();
}

/**
 * Save GitHub's receipt for a comment Biff just published, stamped so an older import keeps it.
 *
 * `publishedFrom` names the local message the comment was published from.
 */
export function saveCommentReceipt(
  db: Database,
  pr: string,
  comment: DiscussionComment,
  kind: "issue_comment" | "inline_comment",
  publishedFrom?: string,
): void {
  writeComment(db, pr, comment, kind, publishedFrom, Date.now());
}

/** Record a review Biff submitted, stamped so an import that started earlier keeps it. */
export function saveReviewReceipt(db: Database, pr: string, review: DiscussionComment): void {
  writeReview(db, pr, review, Date.now());
}

/**
 * Reconstruct discussions from canonical messages, not a second copy of conversation text.
 *
 * GitHub-only coordinates supplement the message rows; current attachments and resolution
 * come from their thread so an acknowledged local action appears on the next SQLite read.
 */
export function readConversation(
  storage: Storage,
  pr: string,
  viewer: string,
  permissions = true,
): Conversation {
  const db = storage.db;
  const comments: DiscussionComment[] = [];
  const inline: DiscussionComment[] = [];
  const identity = queryReviewByAlias(db, pr);
  const attachments = identity ? queryAttachmentsByThread(db, identity.id) : new Map();
  for (const row of queryGitHubMessages(db, pr)) {
    const context = JSON.parse(row.github_context ?? "{}") as Partial<DiscussionComment>;
    const remoteThread =
      permissions && row.github_thread
        ? (JSON.parse(row.github_thread) as DiscussionComment["reviewThread"])
        : undefined;
    const saved = attachments.get(row.thread_id);
    const attachment: CommentAttachment | undefined = saved && {
      path: saved.path,
      side: saved.side,
      line: saved.line,
      commitId: saved.commit_id,
      baseCommitId: saved.base_commit_id,
      matched: Boolean(saved.matched),
    };
    const comment: DiscussionComment = {
      ...context,
      id: row.github_id,
      body: row.author === "agent" ? `**Agent:**\n\n${row.body}` : row.body,
      user: { ...context.user, login: row.login ?? "" },
      html_url: row.github_url ?? "",
      created_at: row.published_at ?? "",
      ...(remoteThread
        ? { reviewThread: { ...remoteThread, resolved: Boolean(row.resolved) } }
        : {}),
      ...(attachment && !context.in_reply_to_id ? { biffAttachment: attachment } : {}),
      ...(row.biff_resolved === null ? {} : { biffResolved: Boolean(row.biff_resolved) }),
    };
    (row.github_kind === "issue_comment" ? comments : inline).push(comment);
  }
  return {
    comments,
    inline,
    reviews: queryReviewComments(db, pr),
    viewer,
    commentReads: commentReadsByAlias(storage, pr),
  };
}

/** The PR's published replies and submitted reviews, which unread counts and bot receipts read. */
export function conversationEvents(db: Database, pr: string): PullEvent[] {
  const events: PullEvent[] = queryGitHubMessageEvents(db, pr).map((message) => ({
    key: `${message.github_kind === "issue_comment" ? "general" : "inline"}:${message.github_id}`,
    actor: message.login ?? "",
    at: message.published_at ?? "",
    kind: "reply",
    ...(message.thread_key ? { thread: message.thread_key } : {}),
  }));
  return [...events, ...queryReviewEvents(db, pr)];
}

/** Import one review from GitHub, unless Biff recorded it after `startedAt`; returns whether it did. */
function importReview(
  db: Database,
  pr: string,
  review: DiscussionComment,
  startedAt: number,
): boolean {
  if (queryReviewChangedSince(db, pr, review.id, startedAt)) return false;
  writeReview(db, pr, review, null);
  return true;
}

/** Upsert a review; `stamp` is Biff's change time, or null to keep the row's stamp. */
function writeReview(db: Database, pr: string, review: DiscussionComment, stamp: number | null) {
  // Strip Biff's hidden publication marker, so an empty review stays empty and isn't unread.
  upsertReview(db, pr, review, withoutPublicationMarker(review.body ?? ""), stamp);
}

/**
 * The local thread for a GitHub comment, creating one when there is none.
 *
 * A comment Biff already holds finds its thread first, even in a working copy's review. Otherwise
 * the PR's review holds it: general comments share one thread, which has no anchor, and a new
 * inline thread gets its anchor later, from its root comment's coordinates.
 */
function thread(
  db: Database,
  pr: string,
  key: string | null,
  kind: "inline" | "general",
  githubId: number,
): string {
  const existing = queryGitHubMessageThread(
    db,
    pr,
    kind === "general" ? "issue_comment" : "inline_comment",
    kind === "inline" && key ? Number(key.slice(7)) : githubId,
  );
  if (existing) {
    updateThreadKey(db, existing, key);
    return existing;
  }
  const review = db.transaction(() => {
    const identity = insertReviewIfMissing(db, pr, newReviewId());
    updateReviewPr(db, identity.id, pr);
    return identity;
  })();
  const same = key ? queryThreadWithKey(db, review.id, key) : undefined;
  if (same) return same;
  return insertGitHubThread(db, review.id, kind, key);
}

/**
 * Import one comment from GitHub, unless Biff changed it after `startedAt`; returns whether it did.
 *
 * Biff's change is newer when it published, edited or deleted the message, or resolved its thread.
 */
function importComment(
  db: Database,
  pr: string,
  comment: DiscussionComment,
  kind: "issue_comment" | "inline_comment",
  startedAt: number,
): boolean {
  const message = queryGitHubMessageStamps(db, pr, kind, comment.id);
  // Every comment of an inline thread carries the thread's resolution, so a new reply checks
  // its root's thread. I.e. a reply 7 to root 5 looks up the thread holding comment 5.
  const root = comment.in_reply_to_id
    ? queryGitHubMessageStamps(db, pr, kind, comment.in_reply_to_id)
    : message;
  if ((message?.message ?? -1) >= startedAt || (root?.thread ?? -1) >= startedAt) return false;
  writeComment(db, pr, comment, kind, undefined, null);
  return true;
}

/**
 * Save a GitHub comment as a message in its local thread.
 *
 * An inline comment that Biff published becomes its local message rather than a second copy; see
 * `claimPublication`. `publishedFrom` names that message when the caller just published it.
 * A new inline root also gets its GitHub coordinates as an anchor, which Biff needs to show and
 * follow the thread in the diff. `stamp` is Biff's change time, or null to keep the row's stamp.
 */
function writeComment(
  db: Database,
  pr: string,
  comment: DiscussionComment,
  kind: "issue_comment" | "inline_comment",
  publishedFrom: string | undefined,
  stamp: number | null,
): void {
  if (kind === "inline_comment") claimPublication(db, pr, comment, publishedFrom);
  const threadId = thread(
    db,
    pr,
    kind === "issue_comment" ? "general" : `inline:${comment.in_reply_to_id ?? comment.id}`,
    kind === "issue_comment" ? "general" : "inline",
    comment.id,
  );
  const body = withoutPublicationMarker(comment.body ?? "");
  upsertGitHubMessage(db, threadId, pr, kind, comment, body, stamp);

  // A thread that Biff started, or that a follow-up flag created, already has an anchor; keep it.
  if (kind === "inline_comment" && !comment.in_reply_to_id && comment.path) {
    insertGitHubAnchorIfMissing(
      db,
      threadId,
      comment.path,
      comment.side ?? "RIGHT",
      comment.original_line ?? comment.line ?? 1,
      comment.original_commit_id ?? comment.commit_id ?? "",
      comment.diff_hunk ?? body,
    );
  }
  // The body and GitHub ID have their own columns, so only GitHub's other fields go in the JSON.
  const {
    id,
    body: ignoredBody,
    user,
    html_url,
    created_at,
    reviewThread,
    biffAttachment,
    biffResolved,
    ...context
  } = comment;
  updateGitHubContext(
    db,
    pr,
    kind,
    id,
    JSON.stringify({ ...context, ...(user.type ? { user: { type: user.type } } : {}) }),
  );
  if (reviewThread) updateGitHubThread(db, threadId, reviewThread);
}

/**
 * Give a local message the GitHub ID of the comment it was published as, if it has none yet.
 *
 * That happens when GitHub accepted a publish but its response was lost, or the daemon stopped
 * before saving it. The comment's hidden marker names the local thread and message. Its text must
 * also match: a message edited after an unconfirmed publish stays unsent, and the published
 * comment is imported on its own. `publishedFrom` is a message the caller just published under
 * another marker, so its text is not compared.
 */
function claimPublication(
  db: Database,
  pr: string,
  comment: DiscussionComment,
  publishedFrom?: string,
): void {
  const review = queryReviewByAlias(db, pr);
  if (!review) return;
  if (queryHasInlineMessage(db, pr, comment.id)) return;
  const marker = publicationMarkerIds(comment.body ?? "");
  const id = publishedFrom ?? marker?.messageId;
  if (id === undefined) return;
  const local = queryUnpublishedMessage(db, id, review.id);
  if (!local) return;

  // A marker match needs the marker's thread and the same text; `publishedFrom` needs neither.
  // Biff publishes an agent's message with an "**Agent:**" heading; see `publishThread`.
  const published = `${local.author === "agent" ? "**Agent:**\n\n" : ""}${local.body}`;
  if (
    publishedFrom === undefined &&
    (local.thread_id !== marker!.threadId ||
      published !== withoutPublicationMarker(comment.body ?? ""))
  )
    return;
  updateInlineMessageClaimed(db, id, pr, comment.id);
}
