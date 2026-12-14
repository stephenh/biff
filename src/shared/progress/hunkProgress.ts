import { autoReviewedFiles } from "../preferences";
import { isImportOnly, type HunkIdentity, type RenderedHunk } from "../diffs/hunkIdentity";
import type { ImportGroup } from "../diffs/importGroups";

/** Reviewers can skip text hunks in auto-reviewed files and hunks that only change imports. */
export function isReviewableTextHunk(hunk: RenderedHunk, groupsByFile: ImportGroup[][]): boolean {
  return !isAutoReviewedFile(hunk.path) && !isImportOnly(hunk, groupsByFile[hunk.fileIndex]);
}

/** Mobile reviewers can approve text hunks and file changes such as renames separately. */
export function mobileReviewUnits(
  hunks: RenderedHunk[],
  groups: ImportGroup[][],
  metadata: HunkIdentity[],
): HunkIdentity[] {
  const text = hunks.filter((hunk) => isReviewableTextHunk(hunk, groups));
  return [...text, ...metadata.filter((unit) => !isAutoReviewedFile(unit.path))];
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
