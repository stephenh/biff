import { parsePatchFiles, type FileDiffMetadata } from "@pierre/diffs";
import { splitSemanticChanges } from "../../shared/diffs/semanticChanges";

/**
 * Parse a review's patch into files, rejecting a patch with none.
 *
 * The server already hides whitespace-only changes: `GhClient` filters GitHub's diffs, and jj and
 * Git run with `--ignore-all-space`.
 */
export function parsePatch(text: string): FileDiffMetadata[] {
  const files = parsePatchFiles(text, undefined, true).flatMap((entry) => entry.files);
  if (files.length === 0) throw new Error("No file changes found in this diff.");
  return splitSemanticChanges(files);
}
