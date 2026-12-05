import type { FileDiffMetadata } from "@pierre/diffs";
import type { ReviewLine } from "../shared/types";
import { firstChangeLine } from "../shared/changeProgress";

export interface CodeLocation extends ReviewLine {
  /** Historical coordinates are a navigation hint, not an attachment to the current diff. */
  approximate?: boolean;
}

export interface HunkPosition {
  fileIndex: number;
  hunkIndex: number;
  lineIndex?: number;
}

/** Move through change blocks across files, stopping at the ends of the review. */
export function nextHunk(
  files: FileDiffMetadata[],
  current: HunkPosition,
  direction: 1 | -1,
): HunkPosition {
  const hunkIndex = current.hunkIndex + direction;
  if (hunkIndex >= 0 && hunkIndex < changeStarts(files[current.fileIndex]).length) {
    return { fileIndex: current.fileIndex, hunkIndex };
  }

  // Binary or mode-only changes have no text hunks; they remain in the file picker.
  for (
    let fileIndex = current.fileIndex + direction;
    fileIndex >= 0 && fileIndex < files.length;
    fileIndex += direction
  ) {
    const count = changeStarts(files[fileIndex]).length;
    if (count > 0) return { fileIndex, hunkIndex: direction === 1 ? 0 : count - 1 };
  }
  return current;
}

/**
 * Order the change blocks that next/previous unreviewed navigation tries, nearest first.
 *
 * Blocks are compared with the cursor's position in review order: file index, then
 * block index. The cursor doesn't need to be on a block, so a file without change
 * blocks (such as a mode-only change) still counts from its place in the file order.
 * Navigation wraps: after the nearest blocks in the chosen direction, it continues from
 * the other end of the review, so unreviewed work anywhere is reachable.
 *
 * After a completion (`completed` is true, going forward), this file's earlier blocks
 * are tried before later files, so finishing a block doesn't strand earlier work.
 *
 * I.e. on file 8 with blocks in files 2 and 10, forward tries file 10 then file 2, and
 * backward tries file 2 then file 10. With blocks A1 A2 A3 B1, completing A2 tries A3,
 * A1, then B1.
 */
export function unreviewedCandidates<T extends { fileIndex: number; hunkIndex: number }>(
  blocks: readonly T[],
  position: { fileIndex: number; hunkIndex: number },
  direction: 1 | -1,
  completed = false,
): T[] {
  // `blocks` is in review order, so filtering keeps that order.
  const after = blocks.filter((block) => compareToPosition(block, position) > 0);
  const before = blocks.filter((block) => compareToPosition(block, position) < 0);
  // Backward: the nearest earlier block first, then wrap to the end of the review.
  if (direction === -1) return [...before.reverse(), ...after.reverse()];
  // Forward: the next block first, then wrap to the start of the review.
  if (!completed) return [...after, ...before];
  // After a completion: the rest of this file, this file's earlier blocks, later files,
  // then wrap to earlier files.
  return [
    ...after.filter((block) => block.fileIndex === position.fileIndex),
    ...before.filter((block) => block.fileIndex === position.fileIndex),
    ...after.filter((block) => block.fileIndex !== position.fileIndex),
    ...before.filter((block) => block.fileIndex !== position.fileIndex),
  ];
}

/**
 * Locate each change block's first non-blank new line, or deletion for removal-only blocks.
 *
 * Git can put several edits inside one @@ hunk. Context separates navigation stops.
 * Set preferAdditions to false for exact block boundaries, including leading blank rows.
 * I.e. two deletions followed by an addition at unified row 8 focuses row 10.
 */
export function changeStarts(file: FileDiffMetadata, preferAdditions = true): number[] {
  const starts: number[] = [];
  for (const hunk of file.hunks) {
    let line = hunk.unifiedLineStart;
    for (const content of hunk.hunkContent) {
      if (content.type === "context") {
        line += content.lines;
      } else {
        starts.push(preferAdditions ? firstChangeLine(file, content, line)! : line);
        line += content.deletions + content.additions;
      }
    }
  }
  return starts;
}

/**
 * Map renderer coordinates to GitHub's old/new file line numbers.
 *
 * `index` is a 0-based unified row. Pierre reserves rows for the unchanged lines
 * between hunks (`collapsedBefore`) even when they are folded, so a hunk's
 * `unifiedLineStart` counts them. Context rows map to `contextSide`, deletions to
 * LEFT, and additions to RIGHT. Partial patches have no source for collapsed or
 * trailing rows, so those return undefined.
 *
 * I.e. old `1 2 old last 5 6 7 x 9 10` becomes new `1 2 new new2 last 5 6 7 y 9 10`.
 * The hunks are `@@ -3,2 +3,3 @@` at rows 2–5 and `@@ -8 +9 @@` at rows 9–10.
 * Rows 0–1 are collapsed new lines 1–2. Row 2 is LEFT 3 (`old`). Rows 3–4 are RIGHT 3–4.
 * Row 5 is context RIGHT 5. Rows 6–8 are collapsed RIGHT 6–8. Row 9 is LEFT 8.
 * Row 10 is RIGHT 9. Rows 11–12 are trailing RIGHT 10–11.
 */
export function lineLocation(
  file: FileDiffMetadata,
  index: number,
  contextSide: "LEFT" | "RIGHT" = "RIGHT",
): ReviewLine | undefined {
  for (const hunk of file.hunks) {
    // Three cursors walk the hunk in step: the unified row, and the old and new
    // line numbers that row would have. Each starts at the hunk's first row.
    let rendered = hunk.unifiedLineStart;
    let oldLine = hunk.deletionStart;
    let newLine = hunk.additionStart;

    // The row sits in the collapsed lines just above this hunk. Those lines are
    // unchanged, so count back from the hunk's first line on the chosen side.
    // I.e. row 0 is 2 rows above row 2, which is new line 3, so it is new line 1.
    if (!file.isPartial && index >= rendered - hunk.collapsedBefore && index < rendered) {
      return {
        path: file.name,
        line: (contextSide === "LEFT" ? oldLine : newLine) - (rendered - index),
        side: contextSide,
      };
    }

    for (const content of hunk.hunkContent) {
      // A change block renders all of its deletions, then all of its additions.
      const count =
        content.type === "context" ? content.lines : content.deletions + content.additions;
      if (index >= rendered && index < rendered + count) {
        const offset = index - rendered;
        // Context on the left: count old lines from the block's first old line.
        if (content.type === "context" && contextSide === "LEFT")
          return { path: file.name, line: oldLine + offset, side: "LEFT" };
        // The first `deletions` rows of a change block are its deleted lines.
        if (content.type === "change" && offset < content.deletions)
          return { path: file.name, line: oldLine + offset, side: "LEFT" };
        // Otherwise it is context on the right, or an addition. Additions follow
        // the deletions, so skip those rows. I.e. with 1 deletion, row offset 1
        // is the block's first new line.
        return {
          path: file.name,
          line: newLine + offset - (content.type === "change" ? content.deletions : 0),
          side: "RIGHT",
        };
      }

      // Context advances both sides. A change block advances each side by its own count.
      rendered += count;
      oldLine += content.type === "context" ? count : content.deletions;
      newLine += content.type === "context" ? count : content.additions;
    }
  }

  // Unchanged lines after the last hunk fill rows up to `file.unifiedLineCount`.
  // They line up with the lines that follow the last hunk on each side.
  const last = file.hunks.at(-1);
  if (
    !file.isPartial &&
    last &&
    index >= last.unifiedLineStart + last.unifiedLineCount &&
    index < file.unifiedLineCount
  ) {
    // I.e. the last hunk covers rows 9–10 and new line 9, so row 11 is new line 10.
    const offset = index - last.unifiedLineStart - last.unifiedLineCount;
    return {
      path: file.name,
      line:
        (contextSide === "LEFT"
          ? last.deletionStart + last.deletionCount
          : last.additionStart + last.additionCount) + offset,
      side: contextSide,
    };
  }
}

/**
 * Find the closest included line on the original side, falling back to the other side if empty.
 *
 * Outdated coordinates cannot identify the original code. Clamp to a current hunk instead
 * of loading unchanged source or rejecting a line beyond EOF. I.e. old RIGHT line 42
 * between current RIGHT ranges 10–15 and 45–50 navigates to RIGHT line 45.
 */
export function closestDiffLine(
  file: FileDiffMetadata,
  location: ReviewLine,
): ReviewLine | undefined {
  const sides = [location.side, location.side === "LEFT" ? "RIGHT" : "LEFT"] as const;
  for (const side of sides) {
    let closest: ReviewLine | undefined;
    let distance = Infinity;
    for (const hunk of file.hunks) {
      const start = side === "LEFT" ? hunk.deletionStart : hunk.additionStart;
      const count = side === "LEFT" ? hunk.deletionCount : hunk.additionCount;
      if (!count) continue;
      const line = Math.max(start, Math.min(location.line, start + count - 1));
      const delta = Math.abs(line - location.line);
      if (delta < distance) {
        closest = { path: file.name, line, side };
        distance = delta;
      }
    }
    if (closest) return closest;
  }
}

/**
 * Find the nearest changed block by source lines, without claiming historical ancestry.
 *
 * Each change block is measured on one side, and the closest block wins. The result
 * is the block's navigation stop from `firstChangeLine`, not the measured line.
 * I.e. blocks at new lines 3–4 and 9 are 3 and 2 lines from RIGHT line 7, so the
 * second block wins.
 */
export function closestChangeLine(
  file: FileDiffMetadata,
  location: ReviewLine,
): ReviewLine | undefined {
  let closest: ReviewLine | undefined;
  let distance = Infinity;
  for (const hunk of file.hunks) {
    // Walk old line, new line and unified row together, as in `lineLocation`.
    let oldLine = hunk.deletionStart;
    let newLine = hunk.additionStart;
    let row = hunk.unifiedLineStart;
    for (const content of hunk.hunkContent) {
      if (content.type === "context") {
        oldLine += content.lines;
        newLine += content.lines;
        row += content.lines;
        continue;
      }
      // Deletion-only blocks remain candidates even when the source selection was on the new side.
      // A LEFT location measures against old lines when the block deleted any.
      // A RIGHT location measures against new lines unless the block added none.
      // Either way the chosen side has rows, so `count` is 0 only for an empty block.
      const useOld = location.side === "LEFT" ? content.deletions > 0 : content.additions === 0;
      const start = useOld ? oldLine : newLine;
      const count = useOld ? content.deletions : content.additions;
      // Clamp the location into start..start+count-1. The distance is 0 inside
      // the block, or how far the location sits past its nearer end.
      const delta = Math.abs(
        location.line - Math.max(start, Math.min(location.line, start + count - 1)),
      );
      // A strict `<` keeps the earlier block when two are equally close.
      // The `!` is safe because a block with rows always has a first change line.
      if (count && delta < distance) {
        closest = lineLocation(file, firstChangeLine(file, content, row)!);
        distance = delta;
      }
      oldLine += content.deletions;
      newLine += content.additions;
      row += content.deletions + content.additions;
    }
  }
  return closest;
}

/** Read source text, not rendered decorations, from a partial patch or hydrated file. */
export function lineText(file: FileDiffMetadata, location: ReviewLine): string | undefined {
  const old = location.side === "LEFT";
  const lines = old ? file.deletionLines : file.additionLines;
  let index = location.line - 1;
  if (file.isPartial) {
    const hunk = file.hunks.find((entry) => {
      const start = old ? entry.deletionStart : entry.additionStart;
      return (
        location.line >= start &&
        location.line < start + (old ? entry.deletionCount : entry.additionCount)
      );
    });
    if (!hunk) return;
    index =
      (old ? hunk.deletionLineIndex : hunk.additionLineIndex) +
      location.line -
      (old ? hunk.deletionStart : hunk.additionStart);
  }
  return lines[index]?.replace(/\r?\n$/, "");
}

/**
 * Compare a block with a review position: negative before it, 0 on it, positive after it.
 *
 * I.e. block 3 of file 2 is after file 2, block 1, and before file 4, block 0.
 */
function compareToPosition(
  block: { fileIndex: number; hunkIndex: number },
  position: { fileIndex: number; hunkIndex: number },
): number {
  return block.fileIndex - position.fileIndex || block.hunkIndex - position.hunkIndex;
}
