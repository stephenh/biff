import { autoReviewedFiles } from "../preferences";
import type { HunkIdentity } from "../diffs/hunkIdentity";

export interface ReviewedHunk extends HunkIdentity {
  head: string;
  reviewedAt: string;
}
export interface ReviewIdentity {
  id: string;
  pr?: string;
  local?: { workingCopy: string; bookmark: string };
  closed: boolean;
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
