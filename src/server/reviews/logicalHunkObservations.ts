import { matchesHunk, type HunkIdentity } from "../../shared/diffs/hunkIdentity";
import { hunkLineCounts } from "../../shared/diffs/hunkText";
import type {
  Comparison,
  HunkHistory,
  SeenHunks,
} from "../../shared/reviews/logicalHunkObservations";
import type { ReviewId } from "../../shared/reviews/reviews";
import { approvedPredecessors } from "./approvedPredecessors";
import { queryComparisonHunks, queryHunkHistory } from "../stores/logicalHunkObservationStore";
import {
  querySeenHunks,
  queryObservedHunks,
  updateSeenAt,
  type ObservedHunk,
} from "../stores/logicalHunkStore";
import type { Storage } from "../database/storage";

/** Return every hunk the reader has seen in this review and mark which ones appear in this comparison. */
export function seenHunks(
  storage: Storage,
  reviewId: ReviewId | undefined,
  comparison: Comparison,
): SeenHunks {
  return reviewId ? querySeenHunks(storage.db, reviewId, comparison) : { ...comparison, hunks: [] };
}

/** Match current hunks to earlier approvals, including seen versions only when the viewer requests them. */
export function filePredecessors(
  storage: Storage,
  reviewId: ReviewId | undefined,
  input: Comparison & { path: string; includeSeen?: boolean },
): ReturnType<typeof approvedPredecessors> {
  if (!reviewId) return [];
  const rows = queryComparisonHunks(storage.db, reviewId, input.path, input, input.includeSeen);
  return approvedPredecessors(rows);
}

/**
 * Return history only for hunks the reader has seen that are absent from the displayed comparison.
 * Without a comparison, use the latest recorded PR diff to determine which hunks are absent.
 */
export function historicalHunks(
  storage: Storage,
  reviewId: ReviewId | undefined,
  path: string,
  comparison?: Comparison,
): HunkHistory {
  if (!reviewId) return { observations: [], missing: 0 };
  return queryHunkHistory(storage.db, reviewId, path, comparison);
}

/**
 * Record when the reader first saw a hunk, and return that time.
 *
 * The hunk must be in the comparison the browser showed, as the server recorded it. The browser
 * saves this a moment after focus, and the PR may have moved since.
 */
export function seeHunk(
  storage: Storage,
  reviewId: ReviewId,
  identity: HunkIdentity,
  comparison: Comparison,
): Promise<{ seenAt: string }> {
  return storage.serialize("review", async () =>
    storage.db.transaction(() => {
      const db = storage.db;
      const rows = queryObservedHunks(db, reviewId, identity, comparison);
      const row = rows.find((row) => matchesHunkObservation(row, identity));
      if (!row)
        throw new Error(
          "This hunk is not in the captured comparison. Refresh the review and try again.",
        );
      const seenAt = row.seenAt ?? new Date().toISOString();
      updateSeenAt(db, row.id, seenAt);
      return { seenAt };
    })(),
  );
}

/** Match duplicate hunks by added or deleted line coordinates, not the side with no changed lines. */
function matchesHunkObservation(hunk: ObservedHunk, identity: HunkIdentity): boolean {
  const observed = { ...hunk.observed };
  const counts = hunkLineCounts(hunk.diffText ?? "");

  // Addition-only and deletion-only hunks use insertion-point coordinates on
  // the side with no changed lines. Hunk identities instead use the next source
  // line. Match the added or deleted lines to distinguish occurrences.
  // I.e. +text at new line 92 can have @@ -90,0 +92,1 @@.
  if (counts.old === 0 && counts.new > 0) observed.oldLine = identity.oldLine;
  if (counts.new === 0 && counts.old > 0) observed.newLine = identity.newLine;
  return matchesHunk(observed, identity);
}
