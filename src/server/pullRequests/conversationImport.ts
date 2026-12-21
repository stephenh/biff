import type { Database } from "bun:sqlite";
import type { Conversation, GitHubComment } from "../../shared/discussions/githubComments";
import type { PendingComment } from "../../shared/discussions/pendingReview";
import { updateReviewPr, insertReviewIfMissing, queryReviewByAlias } from "../reviews/reviewStore";
import {
  matchesSubmittedText,
  publicationMarkerIds,
  stripPublicationMarker,
  withoutPublicationMarker,
  type GitHubClient,
} from "../github/githubClient";
import type { Storage } from "../database/storage";
import type { ThreadSync } from "../discussions/threadSync";
import { notifyDiscussion } from "../discussions/discussionThreads";
import { clearPublishedComments } from "../discussions/pendingReviews";
import { invalidateSinceReview } from "../progress/sinceReview";
import { findOrCreateReview, newReviewId } from "../reviews/reviews";
import { prAlias } from "../../shared/reviewAlias";
import {
  updateInlineMessageClaimed,
  insertGitHubThread,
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
import { insertGitHubAnchorIfMissing } from "../discussions/anchorStore";
import {
  queryHasPullRequest,
  updateConversationStale,
  updateMissingReviewsDeleted,
  queryReviewChangedSince,
  updateConversationViewer,
  upsertReview,
  storeSummary,
  updateConversationRefreshedAt,
} from "./pullRequestStore";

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
 * `publishedFrom` records which pending message and wording the caller sent.
 */
export function saveCommentReceipt(
  db: Database,
  pr: string,
  comment: GitHubComment,
  kind: "issue_comment" | "inline_comment",
  publishedFrom?: PendingComment,
): void {
  writeComment(db, pr, comment, kind, publishedFrom, Date.now());
}

/** Record a review Biff submitted, stamped so an import that started earlier keeps it. */
export function saveReviewReceipt(db: Database, pr: string, review: GitHubComment): void {
  writeReview(db, pr, review, Date.now());
}

/**
 * Fetch a PR's whole conversation from GitHub, save it, and return it with Biff's attachments.
 *
 * It reads every page of comments, reviews and review threads. A PR Biff hasn't saved yet gets its
 * summary first, so the import has a row to attach to.
 */
export async function refreshConversation(
  storage: Storage,
  github: Pick<GitHubClient, "conversation" | "trackedPullRequests">,
  threadSync: Pick<ThreadSync, "refresh" | "attach">,
  repo: string,
  number: number,
): Promise<Conversation> {
  const alias = prAlias(repo, number);
  // A comment, edit or resolution Biff saves during the fetch is newer than what GitHub sends.
  const startedAt = Date.now();
  const conversation = await github.conversation(repo, number);
  if (!queryHasPullRequest(storage.db, alias)) {
    const [tracked] = await github.trackedPullRequests([alias]);
    storeSummary(storage.db, tracked.pr);
  }
  const review = await findOrCreateReview(storage, alias);
  storage.db.transaction(() => {
    saveConversation(storage.db, alias, conversation, conversation.viewer!, startedAt);
    invalidateSinceReview(storage.db, review.id, conversation.viewer!);
  })();
  await announceConversation(storage, threadSync, repo, number, conversation);
  const attached = await threadSync.attach(
    repo,
    number,
    conversation.inline.map(stripPublicationMarker),
  );
  return { ...conversation, inline: attached };
}

/** Save a fetched conversation and the viewer it was read as. Call it inside a transaction. */
export function saveConversation(
  db: Database,
  pr: string,
  conversation: Conversation,
  viewer: string,
  startedAt: number,
): void {
  // A partial import leaves the inbox's copy stale, so its next refresh reads every page.
  if (!importConversation(db, pr, conversation, startedAt)) updateConversationStale(db, pr);
  updateConversationViewer(db, pr, viewer);
}

/**
 * Tell open discussions about a saved conversation, and attach its GitHub threads.
 *
 * Only inline comments can publish local messages or add threads, so a conversation without
 * them changes nothing here.
 */
export async function announceConversation(
  storage: Storage,
  threadSync: Pick<ThreadSync, "refresh">,
  repo: string,
  number: number,
  conversation: Conversation,
): Promise<void> {
  if (!conversation.inline.length) return;
  // The import may have published local messages and added GitHub threads that need attachments.
  notifyDiscussion(storage);
  await threadSync.refresh(repo, number);
}

/** Import one review from GitHub, unless Biff recorded it after `startedAt`; returns whether it did. */
function importReview(db: Database, pr: string, review: GitHubComment, startedAt: number): boolean {
  if (queryReviewChangedSince(db, pr, review.id, startedAt)) return false;
  writeReview(db, pr, review, null);
  return true;
}

/** Upsert a review; `stamp` is Biff's change time, or null to keep the row's stamp. */
function writeReview(db: Database, pr: string, review: GitHubComment, stamp: number | null) {
  // Strip Biff's hidden publication marker, so an empty review stays empty and isn't unread.
  upsertReview(db, pr, review, withoutPublicationMarker(review.body ?? ""), stamp);
}

/**
 * The saved thread for a GitHub comment, creating one when there is none.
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
  comment: GitHubComment,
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
 * Save a GitHub comment as a message in its saved thread.
 *
 * An inline comment that Biff published becomes its local message rather than a second copy; see
 * `claimPublication`. `publishedFrom` names that message when the caller just published it.
 * A new inline root also gets its GitHub coordinates as an anchor, which Biff needs to show and
 * follow the thread in the diff. `stamp` is Biff's change time, or null to keep the row's stamp.
 */
function writeComment(
  db: Database,
  pr: string,
  comment: GitHubComment,
  kind: "issue_comment" | "inline_comment",
  publishedFrom: PendingComment | undefined,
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
 * before saving it. The comment's hidden marker names the Biff thread and message. Its text must
 * also match: a message edited after an unconfirmed publish stays unsent, and the published
 * comment is imported on its own. `publishedFrom` identifies a message the caller just published
 * under another marker. Its text can still change in another tab before the receipt arrives.
 */
function claimPublication(
  db: Database,
  pr: string,
  comment: GitHubComment,
  publishedFrom?: PendingComment,
): void {
  const review = queryReviewByAlias(db, pr);
  if (!review) return;
  const marker = publicationMarkerIds(comment.body ?? "");
  const id = publishedFrom?.id ?? marker?.messageId;
  if (id === undefined) return;
  const local = queryUnpublishedMessage(db, id, review.id);
  if (!local) return;
  if (queryHasInlineMessage(db, pr, comment.id)) {
    // A refresh can import a legacy post before Retry identifies its pending draft.
    // Keep the existing GitHub thread and retire only the draft the reader actually posted.
    if (publishedFrom?.id) clearPublishedComments(db, review.id, [publishedFrom]);
    return;
  }

  if (publishedFrom?.id) {
    // A legacy receipt names the submission, and the reader may have edited its text on GitHub.
    if (local.body !== publishedFrom.body) return;
  } else {
    // Imports have only the marker. Biff prefixes agent messages with a heading in publishThread.
    const published = `${local.author === "agent" ? "**Agent:**\n\n" : ""}${local.body}`;
    if (
      local.thread_id !== marker?.threadId ||
      !matchesSubmittedText(comment.body ?? "", published)
    )
      return;
  }
  updateInlineMessageClaimed(db, id, pr, comment.id);
}
