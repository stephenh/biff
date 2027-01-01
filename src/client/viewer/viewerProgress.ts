import type { FileDiffMetadata } from "@pierre/diffs";
import type { HunkIdentity, RenderedHunk } from "../../shared/diffs/hunkIdentity";
import type { ImportGroup } from "../../shared/diffs/importGroups";
import { fileReviewed, isReviewableTextHunk } from "../../shared/reviews/logicalHunks";
import type { HunkProgress } from "../reviews/useLogicalHunks";

interface ViewerProgress {
  reviewableHunks: RenderedHunk[];
  totalReviewedHunks: number;
  byFile: { hunks: RenderedHunk[]; reviewed: number; total: number; complete: boolean }[];
  reviewedFileCount: number;
}

/** Count text hunks and mark complete files. Individual commits have no review, so leave every file unmarked. */
export function viewerProgress(
  files: Pick<FileDiffMetadata, "name">[],
  groups: ImportGroup[][],
  progress: Pick<HunkProgress, "hunks" | "metadata" | "reviewed"> | undefined,
): ViewerProgress {
  const byFile: ViewerProgress["byFile"] = files.map(() => ({
    hunks: [],
    reviewed: 0,
    total: 0,
    complete: false,
  }));
  const result: ViewerProgress = {
    byFile,
    reviewableHunks: [],
    totalReviewedHunks: 0,
    reviewedFileCount: 0,
  };
  if (!progress) return result;

  // Keep patch order for navigation and count each approval once for both progress displays.
  for (const hunk of progress.hunks) {
    if (!isReviewableTextHunk(hunk, groups)) continue;
    const file = byFile[hunk.fileIndex];
    result.reviewableHunks.push(hunk);
    file.total = file.hunks.push(hunk);
    if (progress.reviewed(hunk)) {
      file.reviewed++;
      result.totalReviewedHunks++;
    }
  }

  const metadata = metadataByPath(progress.metadata);
  for (const [index, file] of files.entries()) {
    const counts = byFile[index];
    if (counts.reviewed !== counts.total) continue;
    counts.complete = fileReviewed(file.name, metadata.get(file.name) ?? [], progress.reviewed);
    if (counts.complete) result.reviewedFileCount++;
  }
  return result;
}

/**
 * Group metadata units by path so every diff entry at that path shares them.
 *
 * I.e. when Git replaces an executable with a symlink, both entries require both mode approvals.
 */
export function metadataByPath(changes: HunkIdentity[]): Map<string, HunkIdentity[]> {
  const metadata = new Map<string, HunkIdentity[]>();
  for (const unit of changes) {
    const units = metadata.get(unit.path);
    if (units) units.push(unit);
    else metadata.set(unit.path, [unit]);
  }
  return metadata;
}
