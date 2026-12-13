import { parsePatchFiles, type FileDiffMetadata } from "@pierre/diffs";
import { splitSemanticChanges } from "../../shared/diffs/semanticChanges";

export interface ReviewFile extends FileDiffMetadata {
  /** Pierre needs the entire replacement to highlight changed words in later paragraphs. */
  original: FileDiffMetadata;
}

/**
 * Parse a review's patch into files, rejecting a patch with none.
 *
 * The server already hides whitespace-only changes: `GhClient` filters GitHub's diffs, and jj and
 * Git run with `--ignore-all-space`.
 */
export function parsePatch(text: string): ReviewFile[] {
  const files = parsePatchFiles(text, undefined, true).flatMap((entry) => entry.files);
  if (files.length === 0) throw new Error("No file changes found in this diff.");

  // Copy each section so Biff can split its hunkContent without changing Pierre's original replacement.
  const review = files.map((original) => ({
    ...original,
    original,
    hunks: original.hunks.map((section) => ({ ...section })),
  }));
  splitSemanticChanges(review);
  return review;
}
