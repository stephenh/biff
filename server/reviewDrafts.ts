import type { Database } from "bun:sqlite";
import type { Storage } from "./storage";
import type { ReviewDraft } from "../shared/types";
import type { ReviewThread } from "../shared/discussion";
import type { ReviewId } from "./reviewStore";
import { DiscussionThreads, saveThreadChanges, notifyDiscussion } from "./discussionThreads";

interface DraftState {
  version: number;
  body: string;
  commitId: string;
}

/** Read only the summary and edit version belonging to this review. */
export function readDraftState(db: Database, review: ReviewId): DraftState | undefined {
  const row = db
    .query<{ version: number; body: string; commit_id: string }, [string]>(
      "SELECT version,body,commit_id FROM review_draft_state WHERE review_id=?",
    )
    .get(review);
  return row ? { version: row.version, body: row.body, commitId: row.commit_id } : undefined;
}

/** Review comments remain canonical threads; summary state belongs to the review, not its head. */
export function readReviewDraft(storage: Storage, reviewId: ReviewId): Promise<ReviewDraft> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => {
      const comparison = storage.db
        .query<{ head: string; base: string }, [string]>(
          "SELECT head,base FROM thread_comparisons WHERE review_id=?",
        )
        .get(reviewId);
      return {
        ...draftOf(
          new DiscussionThreads(storage.db).get(reviewId),
          readDraftState(storage.db, reviewId),
        ),
        ...(comparison ? { currentHead: comparison.head, currentBase: comparison.base } : {}),
      };
    })(),
  );
}

/**
 * Save the whole draft unless a newer save already arrived; the newest save wins, even across tabs.
 *
 * `version` is the browser's edit time, so a save that arrives late cannot replace newer text. The
 * server keeps its own locations for existing comments, except when the reader re-anchors one.
 * Published or removed comments stay that way. `addOnly` admits new comments without touching the
 * summary, other comments, or the version, so publishing never loses a comment.
 */
export async function saveReviewDraft(
  storage: Storage,
  reviewId: ReviewId,
  draft: ReviewDraft,
  incoming: ReviewThread[],
  addOnly = false,
): Promise<ReviewDraft> {
  let changed = false;
  const result = await storage.serialize("review", async () =>
    storage.db.transaction(() => {
      const db = storage.db;
      const current = readDraftState(db, reviewId) ?? {
        version: 0,
        body: "",
        commitId: draft.commitId,
      };
      const before = new DiscussionThreads(db).get(reviewId);
      const threads = structuredClone(before);
      if (!addOnly && (draft.version ?? 0) < current.version) return draftOf(threads, current);
      for (const thread of incoming) {
        const owner = db
          .query<{ review_id: string }, [string]>("SELECT review_id FROM review_threads WHERE id=?")
          .get(thread.id);
        if (owner && owner.review_id !== reviewId)
          throw new Error("This comment belongs to another review.");
        const existing = threads.find((entry) => entry.id === thread.id);
        if (existing) {
          if (addOnly || existing.discarded || existing.messages[0]?.published) continue;
          existing.messages[0].body = thread.messages[0].body;
          if (draft.comments.find((comment) => comment.id === thread.id)?.reanchor) {
            existing.anchor = thread.anchor;
            existing.hunk = thread.hunk;
            existing.attachment = thread.attachment;
          }
        } else threads.push(thread);
      }
      if (!addOnly)
        for (const thread of threads) {
          if (
            thread.kind === "review" &&
            !thread.messages[0]?.published &&
            !incoming.some((entry) => entry.id === thread.id)
          )
            thread.discarded = true;
        }
      const next = addOnly
        ? current
        : { version: draft.version ?? 0, body: draft.body, commitId: draft.commitId };
      saveThreadChanges(db, reviewId, before, threads);
      db.query(`INSERT INTO review_draft_state (review_id,version,body,commit_id) VALUES (?,?,?,?)
      ON CONFLICT(review_id) DO UPDATE SET version=excluded.version,body=excluded.body,commit_id=excluded.commit_id`).run(
        reviewId,
        next.version,
        next.body,
        next.commitId,
      );
      db.query("UPDATE reviews SET discussion_version=discussion_version+1 WHERE id=?").run(
        reviewId,
      );
      changed = true;
      return draftOf(threads, next);
    })(),
  );
  if (changed) notifyDiscussion(storage);
  return result;
}

/**
 * Clear what a published review sent, and keep anything whose text changed since.
 *
 * The browser locks the draft while it publishes, so normally nothing changed. A comment edited in
 * another tab meanwhile stays in the draft with its newer text. A publication receipt keeps a
 * recovered response from clearing a summary typed after the first acknowledgement.
 */
export async function acknowledgeReview(
  storage: Storage,
  reviewId: ReviewId,
  sent: ReviewDraft,
  publicationId?: number,
): Promise<void> {
  let changed = false;
  await storage.serialize("review", async () =>
    storage.db.transaction(() => {
      const db = storage.db;
      if (publicationId !== undefined) {
        const inserted = db
          .query(
            "INSERT INTO review_draft_receipts (review_id,kind,token) VALUES (?,'publication',?) ON CONFLICT DO NOTHING",
          )
          .run(reviewId, String(publicationId));
        if (!inserted.changes) return;
      }
      db.query(
        "UPDATE review_draft_state SET body=CASE WHEN body=? THEN '' ELSE body END,version=version+1 WHERE review_id=?",
      ).run(sent.body, reviewId);
      const before = new DiscussionThreads(db).get(reviewId);
      const threads = structuredClone(before);
      for (const comment of sent.comments) {
        const thread = threads.find((entry) => entry.id === comment.id);
        if (!thread || thread.discarded) continue;
        if (!thread.messages[0]?.published && thread.messages[0]?.body !== comment.body) continue;
        thread.discarded = true;
      }
      saveThreadChanges(db, reviewId, before, threads);
      db.query("UPDATE reviews SET discussion_version=discussion_version+1 WHERE id=?").run(
        reviewId,
      );
      changed = true;
    })(),
  );
  if (changed) notifyDiscussion(storage);
}

/** Attachment movement is not a text edit; publication and imported replies can change membership. */
export function draftIntent(threads: ReviewThread[], state: DraftState): string {
  const draft = draftOf(threads, state);
  return JSON.stringify([draft.body, draft.comments.map((comment) => [comment.id, comment.body])]);
}

/** Missing attachments remain actionable draft notes rather than disappearing. */
function draftOf(threads: ReviewThread[], state?: DraftState): ReviewDraft {
  return {
    version: state?.version ?? 0,
    body: state?.body ?? "",
    commitId: state?.commitId ?? "",
    comments: threads
      .filter(
        (thread) => thread.kind === "review" && !thread.discarded && !thread.messages[0]?.published,
      )
      .map((thread) => {
        const location = thread.attachment?.matched ? thread.attachment : thread.anchor;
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
