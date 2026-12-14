import type { FileDiffMetadata } from "@pierre/diffs";
import type { RenderedHunk, HunkIdentity } from "./hunkIdentity";

export interface HunkText {
  diffText: string;
  oldLine: number;
  newLine: number;
  before?: string[];
  after?: string[];
}

/**
 * Each hunk's and metadata unit's diff text, for the history pane to show later.
 *
 * A text hunk's `diffText` is its deleted and added lines, without an @@ header, because the
 * header's line numbers belong to one comparison; `oldLine` and `newLine` record them for it. A
 * metadata unit's text is its rename, mode and index lines. I.e. a hunk replacing old line 4
 * with two lines gives `"-a\n+b\n+c\n"`, with `oldLine` 4.
 */
export function captureHunkTexts(
  files: FileDiffMetadata[],
  hunks: RenderedHunk[],
  metadata: HunkIdentity[] = [],
  contextLines = 0,
): Map<HunkIdentity, HunkText> {
  const result = new Map<HunkIdentity, HunkText>();
  const byRow = new Map(hunks.map((hunk) => [`${hunk.fileIndex}:${hunk.start}`, hunk]));
  for (const [index, file] of files.entries()) {
    for (const section of file.hunks) {
      let row = section.unifiedLineStart;
      let previous: HunkText | undefined;
      let before: string[] | undefined;
      for (const content of section.hunkContent) {
        if (content.type === "context") {
          row += content.lines;
          if (!contextLines) continue;
          const next = byRow.has(`${index}:${row}`);
          const start = content.additionLineIndex;
          const end = start + content.lines;
          // Share context only between visible edits. I.e. with five lines, the first
          // edit gets two and the next gets three. A folded import needs no share.
          const split = previous && next;
          const left = split ? Math.floor(content.lines / 2) : content.lines;
          const right = split ? content.lines - left : content.lines;
          if (previous)
            previous.after = file.additionLines.slice(start, start + Math.min(left, contextLines));
          if (next) before = file.additionLines.slice(end - Math.min(right, contextLines), end);
          continue;
        }
        const hunk = byRow.get(`${index}:${row}`);
        previous = undefined;
        if (hunk) {
          previous = {
            diffText: [
              ...file.deletionLines
                .slice(content.deletionLineIndex, content.deletionLineIndex + content.deletions)
                .map((line) => patchLine("-", line)),
              ...file.additionLines
                .slice(content.additionLineIndex, content.additionLineIndex + content.additions)
                .map((line) => patchLine("+", line)),
            ].join(""),
            // A unified-diff header names the line *before* a side that has no lines.
            // I.e. inserting after old line 10 is `@@ -10,0 +11,2 @@`, not `-11,0`.
            // `hunk.oldLine` is the next old line (11 here), so a hunk without
            // deletions steps back one. Keep it when the hunk has deletions, or
            // when the whole @@ section has none: Pierre then copied the header's start,
            // which already follows this rule (0 for a new file). The max keeps
            // an insertion above line 1 at 0. `newLine` follows the same rule.
            oldLine:
              content.deletions || section.deletionCount === 0
                ? hunk.oldLine
                : Math.max(0, hunk.oldLine - 1),
            newLine:
              content.additions || section.additionCount === 0
                ? hunk.newLine
                : Math.max(0, hunk.newLine - 1),
          };
          if (before) previous.before = before;
          result.set(hunk, previous);
        }
        before = undefined;
        row += content.deletions + content.additions;
      }
    }
    for (const unit of metadata.filter((entry) => entry.path === file.name)) {
      const lines: string[] = [];
      if (file.prevName) lines.push(`rename from ${file.prevName}`, `rename to ${file.name}`);
      if (file.prevMode) lines.push(`old mode ${file.prevMode}`, `new mode ${file.mode}`);
      else if (file.type === "new") lines.push(`new file mode ${file.mode ?? "100644"}`);
      else if (file.type === "deleted") lines.push(`deleted file mode ${file.mode ?? "100644"}`);
      if (file.prevObjectId && file.newObjectId)
        lines.push(`index ${file.prevObjectId}..${file.newObjectId}`);
      result.set(unit, {
        diffText: lines.join("\n") + (lines.length ? "\n" : ""),
        oldLine: 0,
        newLine: 0,
      });
    }
  }
  return result;
}

/** How many old and new lines a saved hunk text has, counted from its `-` and `+` lines. */
export function hunkLineCounts(text: string): { old: number; new: number } {
  const lines = text.split("\n");
  return {
    old: lines.filter((line) => line.startsWith("-")).length,
    new: lines.filter((line) => line.startsWith("+")).length,
  };
}

/**
 * A patch for one file that holds the given hunk texts, so the history pane can render them.
 *
 * The hunks share one file header.
 */
export function renderHunkTexts(path: string, texts: (HunkText & { kind?: string })[]): string {
  const oldPath = JSON.stringify(`a/${path}`);
  const newPath = JSON.stringify(`b/${path}`);
  let patch =
    `diff --git ${oldPath} ${newPath}\n` +
    texts
      .filter((text) => text.kind === "metadata")
      .map((text) => text.diffText)
      .join("");
  const changes = texts.filter((text) => text.kind !== "metadata");
  if (changes.length) patch += `--- ${oldPath}\n+++ ${newPath}\n`;
  for (const text of changes) {
    const counts = hunkLineCounts(text.diffText);
    const before = text.before ?? [];
    const after = text.after ?? [];
    const context = before.length + after.length;
    // A zero-length side names the previous line. Adding context makes it a real range again.
    // I.e. an insertion after old line 10 with two leading lines starts at 10 + 1 - 2 = 9.
    const oldStart = text.oldLine + Number(context > 0 && !counts.old) - before.length;
    const newStart = text.newLine + Number(context > 0 && !counts.new) - before.length;
    patch += `@@ -${oldStart},${counts.old + context} +${newStart},${counts.new + context} @@\n`;
    patch += before.map((line) => patchLine(" ", line)).join("");
    patch += text.diffText;
    patch += after.map((line) => patchLine(" ", line)).join("");
  }
  return patch;
}

/**
 * One patch line.
 *
 * A line without a final newline gets the "\\ No newline at end of file" marker.
 */
function patchLine(prefix: string, line: string): string {
  return prefix + line + (line.endsWith("\n") ? "" : "\n\\ No newline at end of file\n");
}
