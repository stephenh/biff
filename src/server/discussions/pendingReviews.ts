import type { Database } from "bun:sqlite";
import type { Storage } from "../database/storage";
import type { PendingComment, PendingReview } from "../../shared/discussions/pendingReview";
import type { ReviewId } from "../../shared/reviews/reviews";
import { threadLocation, type ReviewThread } from "../../shared/discussions/discussion";
import { updateDiscussionVersion } from "../stores/reviewStore";
import { DiscussionThreads, saveThreadChanges, notifyDiscussion } from "./discussionThreads";
import { queryThreadReviewId } from "../stores/reviewThreadStore";
import { queryAttachmentHead } from "../stores/threadAttachmentHeadStore";
import { insertPublicationReceipt } from "../stores/pendingReviewReceiptStore";
import {
  updateSentSummaryCleared,
  queryPendingReview,
  upsertPendingReview,
  type PendingReviewRow,
} from "../stores/pendingReviewStore";

/**
 * The review's pending review: its summary and its unsent pending comments, with the head and base
 * the comments are attached to. The summary belongs to the review, not to one head.
 */
export function readPendingReview(storage: Storage, reviewId: ReviewId): Promise<PendingReview> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => {
      const comparison = queryAttachmentHead(storage.db, reviewId);
      return {
        ...pendingReviewOf(
          new DiscussionThreads(storage.db).get(reviewId),
          queryPendingReview(storage.db, reviewId),
        ),
        ...(comparison ? { currentHead: comparison.head, currentBase: comparison.base } : {}),
      };
    })(),
  );
}

/**
 * Save the whole pending review unless a newer save already arrived, so the newest save wins, even
 * across tabs.
 *
 * `version` is the browser's edit time, so a save that arrives late cannot replace newer text. The
 * server keeps its own locations for existing comments, except when the reader re-anchors one.
 * Published or removed comments stay that way. `addOnly` saves new comments without touching the
 * summary, other comments, or the version, so publishing never loses a comment.
 */
export async function savePendingReview(
  storage: Storage,
  reviewId: ReviewId,
  pendingReview: PendingReview,
  incoming: ReviewThread[],
  addOnly = false,
): Promise<PendingReview> {
  let changed = false;
  const result = await storage.serialize("review", async () =>
    storage.db.transaction(() => {
      const db = storage.db;
      const current = queryPendingReview(db, reviewId) ?? {
        version: 0,
        body: "",
        commitId: pendingReview.commitId,
      };
      const before = new DiscussionThreads(db).get(reviewId);
      const threads = structuredClone(before);
      if (!addOnly && (pendingReview.version ?? 0) < current.version)
        return pendingReviewOf(threads, current);
      for (const thread of incoming) {
        const owner = queryThreadReviewId(db, thread.id);
        if (owner && owner !== reviewId) throw new Error("This comment belongs to another review.");
        const existing = threads.find((entry) => entry.id === thread.id);
        if (existing) {
          if (existing.kind === "insight")
            throw new Error("Copy the text into a new review comment.");
          if (addOnly || existing.discarded || existing.messages[0]?.published) continue;
          existing.messages[0].body = thread.messages[0].body;
          if (pendingReview.comments.find((comment) => comment.id === thread.id)?.reanchor) {
            existing.anchor = thread.anchor;
            existing.hunk = thread.hunk;
            existing.attachment = thread.attachment;
          }
        } else threads.push(thread);
      }
      if (!addOnly)
        for (const thread of threads) {
          if (
            thread.kind === "pendingReview" &&
            !thread.messages[0]?.published &&
            !incoming.some((entry) => entry.id === thread.id)
          )
            thread.discarded = true;
        }
      const next = addOnly
        ? current
        : {
            version: pendingReview.version ?? 0,
            body: pendingReview.body,
            commitId: pendingReview.commitId,
          };
      saveThreadChanges(db, reviewId, before, threads);
      upsertPendingReview(db, reviewId, next);
      updateDiscussionVersion(db, reviewId);
      changed = true;
      return pendingReviewOf(threads, next);
    })(),
  );
  if (changed) notifyDiscussion(storage);
  return result;
}

/**
 * Clear what a published review sent, and keep anything whose text changed since.
 *
 * The browser locks the pending review while it publishes, so normally nothing changed. A comment
 * edited in another tab meanwhile stays in the pending review with its newer text. A publication
 * receipt keeps a recovered response from clearing a summary typed after the first acknowledgement.
 */
export async function clearPublishedPendingReview(
  storage: Storage,
  reviewId: ReviewId,
  sent: PendingReview,
  publicationId?: number,
): Promise<void> {
  let changed = false;
  await storage.serialize("review", async () =>
    storage.db.transaction(() => {
      const db = storage.db;
      if (publicationId !== undefined && !insertPublicationReceipt(db, reviewId, publicationId))
        return;
      updateSentSummaryCleared(db, reviewId, sent.body);
      clearPublishedComments(db, reviewId, sent.comments);
      changed = true;
    })(),
  );
  if (changed) notifyDiscussion(storage);
}

/** Retire published drafts in the receipt transaction, leaving newer unsent wording intact. */
export function clearPublishedComments(
  db: Database,
  reviewId: ReviewId,
  comments: PendingComment[],
): void {
  const before = new DiscussionThreads(db).get(reviewId);
  const threads = structuredClone(before);
  for (const comment of comments) {
    const thread = threads.find((entry) => entry.id === comment.id);
    if (thread?.kind !== "pendingReview" || thread.discarded) continue;
    if (!thread.messages[0]?.published && thread.messages[0]?.body !== comment.body) continue;
    thread.discarded = true;
  }
  saveThreadChanges(db, reviewId, before, threads);
  updateDiscussionVersion(db, reviewId);
}

/** Comments whose attachment is missing stay in the pending review, so the reader can re-anchor them. */
function pendingReviewOf(threads: ReviewThread[], state?: PendingReviewRow): PendingReview {
  return {
    version: state?.version ?? 0,
    body: state?.body ?? "",
    commitId: state?.commitId ?? "",
    comments: threads
      .filter(
        (thread) =>
          thread.kind === "pendingReview" && !thread.discarded && !thread.messages[0]?.published,
      )
      .map((thread) => {
        const location = threadLocation(thread);
        return {
          id: thread.id,
          path: location.path,
          side: location.side,
          line: location.line,
          body: thread.messages[0].body,
          commitId: location.commitId,
          baseCommitId: location.baseCommitId,
          ...(thread.hunk ? { anchor: thread.hunk } : {}),
          needsReanchoring: !thread.attachment?.matched,
        };
      }),
  };
}
