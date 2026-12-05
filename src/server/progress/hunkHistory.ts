import type { Database } from "bun:sqlite";
import { parsePatchFiles } from "@pierre/diffs";
import {
  toHunkIdentity,
  identifyHunks,
  identifyMetadata,
  matchesHunk,
  type HunkIdentity,
} from "../../shared/diffs/hunkIdentity";
import { captureHunkTexts, hunkLineCounts } from "../../shared/diffs/hunkText";
import type { Comparison } from "../../shared/progress/hunkHistory";
import { splitSemanticChanges } from "../../shared/diffs/semanticChanges";
import type { ReviewId } from "../../shared/types";
import {
  queryHunksWithContent,
  queryObservedHunks,
  storeHunkObservation,
  updateSeenAt,
  type ObservedHunkRow,
} from "./hunkStore";
import type { Storage } from "../database/storage";

/** Admit delayed focus saves only for identities in a server-observed comparison. */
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
      const seenAt = row.seen_at ?? new Date().toISOString();
      updateSeenAt(db, row.id, seenAt);
      return { seenAt };
    })(),
  );
}

/**
 * Recover text from a known comparison without treating backfill time as appearance time.
 *
 * A submitted review supplies historical observation evidence. Rows not in that
 * exact patch are left alone; neither flags nor current source presence advance.
 */
export async function backfillHunkHistory(
  db: Database,
  reviewId: ReviewId,
  patch: string,
  head: string,
  base: string,
  submittedAt: string | null,
): Promise<void> {
  const files = splitSemanticChanges(
    parsePatchFiles(patch, undefined, true).flatMap((entry) => entry.files),
  );
  const hunks = await identifyHunks(files);
  const metadata = await identifyMetadata(files, head);
  const texts = captureHunkTexts(files, hunks, metadata);
  db.transaction(() => {
    for (const [unit, text] of texts) {
      const candidates = queryHunksWithContent(db, reviewId, unit.path, unit.hash);
      const row = candidates.find((candidate) => matchesHunk(toHunkIdentity(candidate), unit));
      if (row) storeHunkObservation(db, row.id, head, base, text, submittedAt);
    }
  })();
}

/** Match duplicate hunks by added or deleted line coordinates, not the side with no changed lines. */
function matchesHunkObservation(row: ObservedHunkRow, identity: HunkIdentity): boolean {
  const observed = { ...toHunkIdentity(row), oldLine: row.observed_old, newLine: row.observed_new };
  const counts = hunkLineCounts(row.diff_text ?? "");

  // Addition-only and deletion-only hunks use insertion-point coordinates on
  // the side with no changed lines. Hunk identities instead use the next source
  // line. Match the added or deleted lines to distinguish occurrences.
  // I.e. +text at new line 92 can have @@ -90,0 +92,1 @@.
  if (counts.old === 0 && counts.new > 0) observed.oldLine = identity.oldLine;
  if (counts.new === 0 && counts.old > 0) observed.newLine = identity.newLine;
  return matchesHunk(observed, identity);
}
