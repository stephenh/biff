import type { FileDiffMetadata } from "@pierre/diffs";
import { lineLocation, lineText } from "../navigation/navigation";

export interface TextPoint {
  line: number;
  side: "LEFT" | "RIGHT";
  column: number;
}

/**
 * Copy one revision's source, or unified display order when a range crosses revisions.
 *
 * Reading source avoids mixing folded deletions and comment previews into a snippet.
 * When both endpoints are on one side, `index` below counts that side's file lines.
 * When they are on different sides, it counts 0-based unified rows instead.
 * I.e. LEFT 1 to LEFT 2 copies old lines 1–2. LEFT 1 (row 0) to RIGHT 1 (row 1)
 * copies rows 0–1: the deleted line, then the added line.
 */
export function selectedSourceText(
  file: FileDiffMetadata,
  anchor: TextPoint,
  target: TextPoint,
): string {
  // Both indexes are file lines for a one-sided range, or unified rows for a mixed one.
  const sameSide = anchor.side === target.side;
  const anchorIndex = sameSide ? anchor.line : textPointIndex(file, anchor);
  const targetIndex = sameSide ? target.line : textPointIndex(file, target);

  // A backward drag still copies top to bottom. On one row, the column decides the order.
  const forward =
    anchorIndex < targetIndex || (anchorIndex === targetIndex && anchor.column <= target.column);
  const start = forward ? anchor : target;
  const end = forward ? target : anchor;
  const first = Math.min(anchorIndex, targetIndex);
  const last = Math.max(anchorIndex, targetIndex);
  const lines: string[] = [];

  for (let index = first; index <= last; index++) {
    // One side: `index` is already a line number on that side.
    // Mixed: `index` is a unified row, which `lineLocation` maps back to a side and line.
    const location = sameSide
      ? { path: file.name, line: index, side: start.side }
      : lineLocation(file, index);
    // A partial patch has no text for omitted rows; refuse rather than copy a gap.
    const text = location && lineText(file, location);
    if (text === undefined)
      throw new Error("Cannot copy omitted source lines. Show unmodified lines first.");
    // Only the endpoints are cut at their columns; middle lines are copied whole.
    lines.push(
      text.slice(index === first ? start.column : 0, index === last ? end.column : undefined),
    );
  }
  return lines.join("\n");
}

/**
 * Reverse source coordinates without depending on the current virtual window.
 *
 * Old/new file lines stay stable when hydration inserts omitted context rows.
 * This is the inverse of `lineLocation`: it maps a side and line to a 0-based
 * unified row. I.e. for `@@ -1 +1,2 @@` replacing `old` with `first`/`second`,
 * LEFT 1 is row 0, RIGHT 1 is row 1 and RIGHT 2 is row 2.
 */
export function textPointIndex(file: FileDiffMetadata, point: TextPoint): number {
  const old = point.side === "LEFT";
  for (const section of file.hunks) {
    // `index` is the unified row and `line` is the same row's line on the point's side.
    let index = section.unifiedLineStart;
    let line = old ? section.deletionStart : section.additionStart;

    // The point is in the collapsed unchanged lines just above this @@ section.
    // I.e. an @@ section starting at line 10 and row 9: line 7 is 3 rows up, at row 6.
    if (!file.isPartial && point.line >= line - section.collapsedBefore && point.line < line)
      return index - (line - point.line);

    for (const content of section.hunkContent) {
      // How many lines this block holds on the point's side.
      const count =
        content.type === "context" ? content.lines : old ? content.deletions : content.additions;
      // Additions render after the block's deletions, so a RIGHT point skips those rows.
      if (point.line >= line && point.line < line + count)
        return (
          index + point.line - line + (content.type === "change" && !old ? content.deletions : 0)
        );
      // Rows advance by every rendered line; `line` only by this side's lines.
      index += content.type === "context" ? content.lines : content.deletions + content.additions;
      line += count;
    }

    // The point is in the unchanged lines after the last @@ section. Here `index` and
    // `line` both point just past the section, so count forward from there.
    if (!file.isPartial && section === file.hunks.at(-1) && point.line >= line)
      return index + point.line - line;
  }
  throw new Error("That word is no longer in this diff.");
}
