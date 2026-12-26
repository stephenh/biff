import type { FileDiffMetadata, FileDiffOptions } from "@pierre/diffs";
import type { ReviewLine } from "../../shared/discussions/discussion";

export type FoldedRange = ReturnType<
  NonNullable<FileDiffOptions<undefined, undefined>["resolveFoldedRanges"]>
>[number];
export interface DeletionFold extends FoldedRange {
  oldLine: number;
  newLine: number;
}

/**
 * Fold only replacement deletions, subtracting import ranges so their controls stay independent.
 *
 * It reads the whole parsed file, not the mounted rows. I.e. a 105-line deletion folds into
 * one strip even when its replacement is in a different virtual window.
 *
 * `imports` must be sorted by `start` and must not overlap, as `findImportGroups`
 * returns them. The loop below relies on that to stop early and to move `start`
 * forward only. I.e. deletions at rows 10–19 with an import group at rows 12–14
 * give two folds: rows 10–11 and rows 15–19.
 */
export function deletionFolds(
  file: FileDiffMetadata,
  imports: readonly { start: number; end: number }[],
): DeletionFold[] {
  const folds: DeletionFold[] = [];
  for (const section of file.hunks) {
    // Walk unified row, old line and new line together.
    let index = section.unifiedLineStart;
    let oldLine = section.deletionStart;
    let newLine = section.additionStart;
    for (const content of section.hunkContent) {
      if (content.type === "context") {
        index += content.lines;
        oldLine += content.lines;
        newLine += content.lines;
        continue;
      }

      // Only replacements fold; a pure deletion has nothing to show in its place.
      if (content.deletions && content.additions) {
        // The deletions render first, at rows index..end inclusive. `start` is the
        // first deleted row that no fold or import group has claimed yet.
        let start = index;
        const end = index + content.deletions - 1;
        for (const range of imports) {
          // This group ends above the rows that are left; try the next one.
          if (range.end < start) continue;
          // This group starts below the deletions, and so does every later group.
          if (range.start > end) break;
          // Fold the deleted rows above the group. The fold's first old line is
          // `oldLine` plus how far `start` sits into the deletions. Every piece
          // keeps the replacement's first new line.
          if (range.start > start)
            folds.push(createFold(start, range.start - 1, oldLine + start - index, newLine));
          // Skip the group's rows. The `continue` above means `range.end` is at
          // least `start`, so this always moves forward; the max is only a guard.
          start = Math.max(start, range.end + 1);
        }
        // Fold whatever deleted rows remain below the last group.
        if (start <= end) folds.push(createFold(start, end, oldLine + start - index, newLine));
      }

      index += content.deletions + content.additions;
      oldLine += content.deletions;
      newLine += content.additions;
    }
  }
  return folds;
}

/**
 * Resolve nearby groups from source coordinates, including blocks outside the mounted window.
 *
 * Keep old-side selection readable even after its temporary peek ends.
 *
 * `folds` is in file order, as `deletionFolds` returns it. A fold spans old lines
 * `oldLine` through `oldLine + end - start`. I.e. a fold at rows 20–24 with
 * `oldLine` 15 covers old lines 15–19.
 */
export function revealedDeletions(
  folds: DeletionFold[],
  near?: ReviewLine,
  reveal?: ReviewLine,
): Set<string> {
  const result = new Set<string>();
  if (near) {
    // Folds above the cursor. On the left, the fold's last old line is above it.
    // On the right, the fold's replacement starts at or above it.
    const before = folds.filter((fold) =>
      near.side === "LEFT"
        ? fold.oldLine + fold.end - fold.start < near.line
        : fold.newLine <= near.line,
    );
    // Folds below the cursor: the fold, or its replacement, starts after it.
    const after = folds.filter((fold) =>
      near.side === "LEFT" ? fold.oldLine > near.line : fold.newLine > near.line,
    );
    // Reveal the 3 nearest folds on each side. The lists are in file order, so the
    // nearest are the last 3 above and the first 3 below.
    for (const fold of [...before.slice(-3), ...after.slice(0, 3)]) result.add(fold.id);
    // A LEFT cursor inside a fold is in neither list above, so reveal that fold too.
    for (const fold of folds) if (foldContains(fold, near)) result.add(fold.id);
  }

  // An old-side `reveal` line opens only the fold that contains it.
  if (reveal) for (const fold of folds) if (foldContains(fold, reveal)) result.add(fold.id);
  return result;
}

/** Whether a source line is one of the fold's deleted lines. */
export function foldContains(fold: DeletionFold, line: ReviewLine): boolean {
  // A fold holds old lines `oldLine` through `oldLine + end - start` (see `revealedDeletions`).
  // A new line can have the same number as a deleted line, so check the side too.
  return (
    line.side === "LEFT" &&
    fold.oldLine <= line.line &&
    fold.oldLine + fold.end - fold.start >= line.line
  );
}

/** The first old line of a deletion fold, read back from its ID; see `createFold`. */
export function deletionFoldLine(id: string): number {
  return Number(id.slice("deletion:".length));
}

/**
 * One deletion fold.
 *
 * Its ID comes from its first old line, which stays put when full source adds rows above it.
 */
function createFold(start: number, end: number, oldLine: number, newLine: number): DeletionFold {
  // `end` is inclusive, so rows 10–11 hold 2 lines.
  const count = end - start + 1;
  return {
    id: `deletion:${oldLine}`,
    start,
    end,
    oldLine,
    newLine,
    label: `${count} deleted ${count === 1 ? "line" : "lines"}`,
    expanded: false,
    kind: "deletion",
  };
}
