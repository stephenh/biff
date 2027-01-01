import type { ReviewedHunk } from "../../shared/reviews/logicalHunks";
import type { Storage } from "../database/storage";
import {
  queryReconciledCursors,
  queryReviewById,
  queryReviewPr,
  updateReconciledHead,
} from "../stores/reviewStore";
import type { ReviewId } from "../../shared/reviews/reviews";
import { isCurrentHunkGeneration, type HunkGeneration } from "./hunkGenerations";
import { identifyPatchUnits, type HunkIdentity } from "../../shared/diffs/hunkIdentity";
import { updateReviewableChanges } from "../stores/prUserStateStore";
import { invalidateSinceReview } from "./sinceReview";
import type { HunkText } from "../../shared/diffs/hunkText";
import {
  upsertLogicalHunk,
  queryHasFlaggedHunks,
  updateMissingDiffText,
  updateNewSinceReview,
  updatePresence,
  queryReviewableHunkIds,
  queryReviewedHunks,
  storeHunkApproval,
  updatePrDiffText,
  updatePrReviewable,
} from "../stores/logicalHunkStore";
import {
  insertHunkObservation,
  upsertHunkObservation,
} from "../stores/logicalHunkObservationStore";

/** The review's approved hunks, read in the review queue, so earlier writes are visible. */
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

/** One hunk in the latest diff, with its text and, for classified PR diffs, whether it counts toward progress. */
export type LatestHunk = HunkIdentity & { reviewable?: boolean; text?: HunkText };

/**
 * Parse a patch into hunks without classifying import-only hunks.
 *
 * Without `reviewable`, recordLatestHunks leaves pr_reviewable unchanged, so only classifyPrHunks can change PR totals.
 */
export async function parsePatchHunks(patch: string, head: string): Promise<LatestHunk[]> {
  const units = await identifyPatchUnits(patch, head);
  if (patch.trim() && !units.files.length)
    throw new Error("Could not identify hunks from this diff");
  const { hunks, metadata, texts } = units;
  return [...hunks, ...metadata].map((unit) => ({ ...unit, text: texts.get(unit) }));
}

/**
 * Record which hunks the latest diff contains for one source, and mark every other hunk as gone from it.
 *
 * Only a complete diff may call this, because absence clears presence and follow-up flags. Presence in
 * the other source is untouched. Generations reject stale fetches and same-head flag reversals. Durable
 * reconciled heads resume this work after a restart, when no in-flight network requests can survive.
 *
 * `viewer` is the reader's GitHub login. A PR comparison uses it to find the reader's latest
 * submitted review, which decides the since-review labels and New changes; a local one has none.
 */
export function recordLatestHunks(
  storage: Storage,
  reviewId: ReviewId,
  hunks: LatestHunk[],
  head: string,
  source: "local" | "pr",
  token: HunkGeneration,
  base?: string,
  viewer?: string,
): Promise<boolean> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => {
      const db = storage.db;
      // PR-side reader state (`pr_user_state`, submitted reviews) is keyed by the PR, such as
      // `owner/name/12`. A local comparison, or a review not linked to a PR, has none.
      const pr = source === "pr" ? queryReviewPr(db, reviewId) : undefined;
      if (!isCurrentHunkGeneration(storage, reviewId, source, token)) return false;
      // The PR reconciliation before this one, read before it is overwritten below.
      const previous = queryReconciledCursors(db, reviewId);
      const wasClosed = queryReviewById(db, reviewId)?.closed;
      // The reviewable units at the previous PR head. A reviewable unit outside this
      // set is new work. With no previous head, `pr_head=NULL` matches nothing.
      const previousUnits = queryReviewableHunkIds(db, reviewId, previous?.prHead ?? null);
      // Label new hunks only when Biff knows both sides of the submitted comparison.
      const submittedReview = pr && viewer && invalidateSinceReview(db, reviewId, viewer, pr);
      // Completion must include units nobody has interacted with yet.
      const present = new Set<string>();
      let newReviewableChanges = false;
      const observedAt = new Date().toISOString();
      for (const hunk of hunks) {
        const id = upsertLogicalHunk(db, reviewId, hunk);
        // A PR's diff replaces the saved text and lines, because Biff rebuilds the PR's patch from
        // them. Otherwise keep the first text and lines seen, and without a base, only the text.
        if (hunk.text && source === "pr" && base !== undefined) {
          updatePrDiffText(db, id, hunk.text);
          upsertHunkObservation(db, id, head, base, hunk.text, observedAt);
        } else if (hunk.text) {
          updateMissingDiffText(db, id, hunk.text.diffText);
          if (base !== undefined) insertHunkObservation(db, id, head, base, hunk.text, observedAt);
        }
        present.add(id);
        if (submittedReview) updateNewSinceReview(db, id);
        if (hunk.reviewable && !previousUnits.has(id)) newReviewableChanges = true;
        // Only a classified PR diff sets `reviewable`; otherwise leave the stored flag.
        if (source === "pr" && hunk.reviewable !== undefined)
          updatePrReviewable(db, id, hunk.reviewable);
      }
      updatePresence(db, reviewId, source, present, head);
      // Only `recordPrHunks` passes a base for PR runs; a PR run without one clears it.
      updateReconciledHead(db, reviewId, source, head, base);
      // Only a complete, classified PR comparison can flag new changes, and a first one never does.
      // All five must hold:
      // - the diff is a PR's, not a local one, and the review is linked to that PR;
      // - it has a base, which only the classified comparison in `recordPrHunks` passes;
      // - the previous PR run also had a base, so this is not the first comparison;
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
