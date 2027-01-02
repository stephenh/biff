import { parsePatchFiles } from "@pierre/diffs";
import type { ImportClassifiedFile } from "../../shared/diffs/importGroups";
import { splitSemanticChanges } from "../../shared/diffs/semanticChanges";

export type ReviewFile = ImportClassifiedFile & {
  /** Pierre needs the entire replacement to highlight changed words in later paragraphs. */
  original: ImportClassifiedFile;
};

/**
 * Parse a review's patch into files, rejecting a patch with none.
 *
 * The server already hides whitespace-only changes: `GhClient` filters GitHub's diffs, and jj and
 * Git run with `--ignore-all-space`. `importLines` is the server's classification of the whole diff,
 * by path; see `PullRequestDiff.importLines`.
 */
export function parsePatch(text: string, importLines?: Record<string, string[]>): ReviewFile[] {
  const files: ImportClassifiedFile[] = parsePatchFiles(text, undefined, true).flatMap(
    (entry) => entry.files,
  );
  if (importLines) {
    // Use a Map, because `importLines[name]` would find a built-in property for a file named
    // `constructor`.
    const byPath = new Map(Object.entries(importLines));
    for (const file of files) file.importLines = new Set(byPath.get(file.name));
  }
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
