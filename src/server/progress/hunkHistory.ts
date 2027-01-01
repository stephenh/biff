import { matchesHunk, type HunkIdentity } from "../../shared/diffs/hunkIdentity";
import { hunkLineCounts } from "../../shared/diffs/hunkText";
import type { Comparison } from "../../shared/progress/hunkHistory";
import type { ReviewId } from "../../shared/reviews/reviews";
import { queryObservedHunks, updateSeenAt, type ObservedHunk } from "../stores/logicalHunkStore";
import type { Storage } from "../database/storage";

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
