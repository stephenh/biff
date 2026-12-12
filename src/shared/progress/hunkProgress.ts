import { autoReviewedFiles } from "../preferences";
import { isImportOnly, type HunkIdentity, type RenderedHunk } from "../diffs/hunkIdentity";
import type { ImportGroup } from "../diffs/importGroups";

/** The dashboard and viewer count the same edits, excluding generated files and folded imports. */
export function reviewableTextHunks(hunks: RenderedHunk[], groups: ImportGroup[][]) {
  return hunks.filter(
    (hunk) => !isAutoReviewedFile(hunk.path) && !isImportOnly(hunk, groups[hunk.fileIndex]),
  );
}

export interface ReviewedHunk extends HunkIdentity {
  head: string;
  reviewedAt: string;
}

/** Empty/excluded files need no approval; non-text changes are explicit review units. */
export function fileReviewed(
  path: string,
  units: HunkIdentity[],
  reviewed: (unit: HunkIdentity) => boolean,
): boolean {
  return isAutoReviewedFile(path) || units.every(reviewed);
}

/** Generated files stay reviewed after edits and never contribute to hunk totals. */
export function isAutoReviewedFile(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return (
    autoReviewedFiles.paths.includes(path) ||
    autoReviewedFiles.names.includes(name) ||
    autoReviewedFiles.suffixes.some((suffix) => name.endsWith(suffix))
  );
}
