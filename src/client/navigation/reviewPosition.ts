import type { RenderedHunk } from "../../shared/diffs/hunkIdentity";
import type { ReviewLine } from "../../shared/types";

/** Restore only the explicit file URL, never a different file or comparison. */
export function readReviewPosition(
  scope: string | undefined,
  path: string | undefined,
): ReviewLine | undefined {
  if (!scope || !path) return;
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(`biff:position:${scope}`) ?? "null");
    if (
      !saved ||
      typeof saved !== "object" ||
      !("path" in saved) ||
      saved.path !== path ||
      !("line" in saved) ||
      typeof saved.line !== "number" ||
      !Number.isSafeInteger(saved.line) ||
      saved.line < 1 ||
      !("side" in saved) ||
      (saved.side !== "LEFT" && saved.side !== "RIGHT")
    )
      return;
    return { path, line: saved.line, side: saved.side };
  } catch {
    /* Browser storage is optional for the reading cursor. */
  }
}

/** Keep tab-local source coordinates independent of commit hashes and hunk identities. */
export function saveReviewPosition(scope: string | undefined, line: ReviewLine) {
  if (!scope) return;
  try {
    sessionStorage.setItem(`biff:position:${scope}`, JSON.stringify(line));
  } catch {
    /* Browser storage is optional for the reading cursor. */
  }
}

/**
 * Choose where a review opens: its first hunk that still needs review, in reading order.
 *
 * Reviewed files, and files GitHub marks Viewed, are skipped. When the URL names a file, the review
 * stays in that file but can still resume at one of its hunks. A file whose remaining work has no
 * text hunk, such as a binary or a mode change, is chosen without a hunk.
 *
 * I.e. with a.ts reviewed and b.ts's second hunk unreviewed, the review opens at that hunk.
 */
export function initialReviewStop(options: {
  /** Whether each file, in reading order, is already reviewed or Viewed. */
  reviewed: boolean[];
  hunks: RenderedHunk[];
  /** The file the URL names, which is the only one the review may open. */
  routeFile?: number;
  /** Whether a hunk still needs review; import-only hunks do not. */
  needsReview(hunk: RenderedHunk): boolean;
}): { fileIndex: number; hunk?: RenderedHunk } | undefined {
  const pendingFiles = options.reviewed.map(
    (reviewed, fileIndex) =>
      (options.routeFile === undefined || fileIndex === options.routeFile) && !reviewed,
  );
  const hunk = options.hunks.find(
    (entry) => pendingFiles[entry.fileIndex] && options.needsReview(entry),
  );
  const fileIndex = hunk?.fileIndex ?? pendingFiles.findIndex(Boolean);
  return fileIndex < 0 ? undefined : { fileIndex, hunk };
}
