import type { ReviewedHunk } from "../../shared/progress/hunkProgress";
import type { Storage } from "../database/storage";
import {
  queryReconciledCursors,
  queryReviewById,
  queryReviewPr,
  updateReconciledHead,
} from "../reviews/reviewStore";
import type { ReviewId } from "../../shared/types";
import {
  beginReconciliation,
  currentReconciliation,
  type HunkReconciliation,
} from "../reviews/reconciliation";
import { parsePatchFiles } from "@pierre/diffs";
import {
  identifyHunks,
  identifyMetadata,
  type HunkIdentity,
} from "../../shared/diffs/hunkIdentity";
import { splitSemanticChanges } from "../../shared/diffs/semanticChanges";
import { queryChangesViewer, updateReviewableChanges } from "../inbox/inboxStore";
import { invalidateSinceReview } from "./sinceReview";
import { queryLatestSubmittedReview } from "../pullRequests/pullRequestStore";
import { captureHunkTexts, type HunkText } from "../../shared/diffs/hunkText";
import {
  upsertLogicalHunk,
  queryHasFlaggedHunks,
  updateMissingDiffText,
  updateNewSinceReview,
  storeHunkObservation,
  updatePresence,
  queryReviewableHunkIds,
  queryReviewedHunks,
  storeHunkApproval,
  updatePrReviewable,
} from "./hunkStore";

/** Read approvals through local/PR aliases after previously admitted writes. */
export function hunkApprovals(storage: Storage, reviewId: ReviewId): Promise<ReviewedHunk[]> {
  return storage.serialize("review", async () => queryReviewedHunks(storage.db, reviewId));
}

/**
 * Commit a batch of approvals atomically.
 *
 * This deliberately leaves in-flight hunk recording alone, because recording never writes approvals.
 */
export function updateHunkApprovals(
  storage: Storage,
  reviewId: ReviewId,
  changes: { identity: HunkIdentity; reviewed: boolean }[],
  head: string,
): Promise<ReviewedHunk[]> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => {
      for (const change of changes) {
        storeHunkApproval(
          storage.db,
          reviewId,
          change.identity,
          head,
          change.reviewed ? new Date().toISOString() : null,
        );
      }
      return queryReviewedHunks(storage.db, reviewId);
    })(),
  );
}

/** Capture the shared generation before fetching comparison evidence. */
export function beginHunkReconciliation(
  storage: Storage,
  reviewId: ReviewId,
  source: "local" | "pr",
): HunkReconciliation {
  return beginReconciliation(storage, reviewId, source);
}

/** One hunk in the latest diff, with its text and, for classified PR diffs, whether it counts toward progress. */
export type LatestHunk = HunkIdentity & { reviewable?: boolean; text?: HunkText };

/**
 * Parse a patch into hunks without classifying import-only hunks.
 *
 * Without `reviewable`, recordLatestHunks leaves pr_reviewable unchanged, so only classifyPrHunks can change PR totals.
 */
export async function parsePatchHunks(patch: string, head: string): Promise<LatestHunk[]> {
  const files = patch.trim()
    ? parsePatchFiles(patch, undefined, true).flatMap((entry) => entry.files)
    : [];
  if (patch.trim() && !files.length) throw new Error("Could not identify hunks from this diff");
  const semantic = splitSemanticChanges(files);
  const hunks = await identifyHunks(semantic);
  const metadata = await identifyMetadata(semantic, head);
  const texts = captureHunkTexts(semantic, hunks, metadata);
  return [...hunks, ...metadata].map((unit) => ({ ...unit, text: texts.get(unit) }));
}

/**
 * Record which hunks the latest diff contains for one source, and mark every other hunk as gone from it.
 *
 * Only a complete diff may call this, because absence clears presence and follow-up flags. Presence in
 * the other source is untouched. Generations reject stale fetches and same-head flag reversals. Durable
 * reconciled heads resume this work after a restart, when no in-flight network requests can survive.
 */
export function recordLatestHunks(
  storage: Storage,
  reviewId: ReviewId,
  hunks: LatestHunk[],
  head: string,
  source: "local" | "pr",
  token: HunkReconciliation,
  base?: string,
): Promise<boolean> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => {
      const db = storage.db;
      // PR-side reader state (`pr_user_state`, submitted reviews) is keyed by the PR, such as
      // `owner/name/12`. A local comparison, or a review not linked to a PR, has none.
      const pr = source === "pr" ? queryReviewPr(db, reviewId) : undefined;
      if (!currentReconciliation(storage, reviewId, source, token)) return false;
      // The PR reconciliation before this one, read before it is overwritten below.
      const previous = queryReconciledCursors(db, reviewId);
      const wasClosed = queryReviewById(db, reviewId)?.closed;
      // The reviewable units at the previous PR head. A reviewable unit outside this
      // set is new work. With no previous head, `pr_head=NULL` matches nothing.
      const previousUnits = queryReviewableHunkIds(db, reviewId, previous?.prHead ?? null);
      const viewer = pr && queryChangesViewer(db, pr);
      if (viewer) invalidateSinceReview(db, reviewId, viewer);
      // Truthy when the viewer has submitted a review with a known base. Then hunks
      // seen for the first time are marked as new since that review.
      const hasSubmittedReview =
        pr && viewer && queryLatestSubmittedReview(db, pr, viewer)?.comparison_base_sha;
      // Completion must include units nobody has interacted with yet.
      const present = new Set<string>();
      let newReviewableChanges = false;
      const observedAt = new Date().toISOString();
      for (const hunk of hunks) {
        const id = upsertLogicalHunk(db, reviewId, hunk);
        // With a base, record a full observation of this comparison. Without one,
        // only keep the first text seen for the hunk.
        if (hunk.text) {
          if (base !== undefined) storeHunkObservation(db, id, head, base, hunk.text, observedAt);
          else updateMissingDiffText(db, id, hunk.text.diffText);
        }
        present.add(id);
        if (hasSubmittedReview) updateNewSinceReview(db, id);
        if (hunk.reviewable && !previousUnits.has(id)) newReviewableChanges = true;
        // Only a classified PR diff sets `reviewable`; otherwise leave the stored flag.
        if (source === "pr" && hunk.reviewable !== undefined)
          updatePrReviewable(db, id, hunk.reviewable);
      }
      updatePresence(db, reviewId, source, present, head);
      // Only `recordPrHunks` passes a base for PR runs; a PR run without one clears it.
      updateReconciledHead(db, reviewId, source, head, base);
      // Only complete, classified PR comparisons can create attention. A first inventory is not a change.
      // All five must hold:
      // - the diff is a PR's, not a local one, and the review is linked to that PR;
      // - it has a base, which only the classified comparison in `recordPrHunks` passes;
      // - the previous PR run also had a base, so this is not the first inventory;
      // - the PR was open before this run;
      // - a reviewable unit appeared that the previous PR head did not have.
      if (pr && base && previous?.prBase && !wasClosed && newReviewableChanges) {
        updateReviewableChanges(db, pr);
      }
      return true;
    })(),
  );
}

/** Classification covers both sides of the complete PR comparison. */
export function needsPrComparison(
  storage: Storage,
  reviewId: ReviewId,
  head: string,
  base: string,
): boolean {
  const cursors = queryReconciledCursors(storage.db, reviewId);
  return cursors?.prHead !== head || cursors.prBase !== base;
}

/** Background follow-up refreshes need a diff only when the flagged PR head changed. */
export function needsFollowUpDiff(storage: Storage, reviewId: ReviewId, head: string): boolean {
  const cursors = queryReconciledCursors(storage.db, reviewId);
  return Boolean(cursors && cursors.prHead !== head && queryHasFlaggedHunks(storage.db, reviewId));
}
