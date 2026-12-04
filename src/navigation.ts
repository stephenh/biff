import type { FileDiffMetadata } from "@pierre/diffs";
import type { ReviewLine } from "../shared/types";
import { firstChangeLine } from "../shared/firstChangeLine";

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

/** Map renderer coordinates to GitHub's old/new file line numbers. */
export function lineLocation(
  file: FileDiffMetadata,
  index: number,
  contextSide: "LEFT" | "RIGHT" = "RIGHT",
): ReviewLine | undefined {
  for (const hunk of file.hunks) {
    let rendered = hunk.unifiedLineStart;
    let oldLine = hunk.deletionStart;
    let newLine = hunk.additionStart;
    if (!file.isPartial && index >= rendered - hunk.collapsedBefore && index < rendered) {
      return {
        path: file.name,
        line: (contextSide === "LEFT" ? oldLine : newLine) - (rendered - index),
        side: contextSide,
      };
    }
    for (const content of hunk.hunkContent) {
      const count =
        content.type === "context" ? content.lines : content.deletions + content.additions;
      if (index >= rendered && index < rendered + count) {
        const offset = index - rendered;
        if (content.type === "context" && contextSide === "LEFT")
          return { path: file.name, line: oldLine + offset, side: "LEFT" };
        if (content.type === "change" && offset < content.deletions)
          return { path: file.name, line: oldLine + offset, side: "LEFT" };
        return {
          path: file.name,
          line: newLine + offset - (content.type === "change" ? content.deletions : 0),
          side: "RIGHT",
        };
      }
      rendered += count;
      oldLine += content.type === "context" ? count : content.deletions;
      newLine += content.type === "context" ? count : content.additions;
    }
  }
  const last = file.hunks.at(-1);
  if (
    !file.isPartial &&
    last &&
    index >= last.unifiedLineStart + last.unifiedLineCount &&
    index < file.unifiedLineCount
  ) {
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

/** Find the nearest changed block by source lines, without claiming historical ancestry. */
export function closestChangeLine(
  file: FileDiffMetadata,
  location: ReviewLine,
): ReviewLine | undefined {
  let closest: ReviewLine | undefined;
  let distance = Infinity;
  for (const hunk of file.hunks) {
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
      const useOld = location.side === "LEFT" ? content.deletions > 0 : content.additions === 0;
      const start = useOld ? oldLine : newLine;
      const count = useOld ? content.deletions : content.additions;
      const delta = Math.abs(
        location.line - Math.max(start, Math.min(location.line, start + count - 1)),
      );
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
