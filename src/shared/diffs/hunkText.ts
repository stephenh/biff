import type { FileDiffMetadata } from "@pierre/diffs";
import type { RenderedHunk, HunkIdentity } from "./hunkIdentity";

export interface HunkText {
  diffText: string;
  oldLine: number;
  newLine: number;
}

/** Extract stable hunk bodies once; positional headers belong to individual observations. */
export function captureHunkTexts(
  files: FileDiffMetadata[],
  hunks: RenderedHunk[],
  metadata: HunkIdentity[] = [],
): Map<HunkIdentity, HunkText> {
  const result = new Map<HunkIdentity, HunkText>();
  const byRow = new Map(hunks.map((hunk) => [`${hunk.fileIndex}:${hunk.start}`, hunk]));
  for (const [index, file] of files.entries()) {
    for (const section of file.hunks) {
      let row = section.unifiedLineStart;
      for (const content of section.hunkContent) {
        if (content.type === "context") {
          row += content.lines;
          continue;
        }
        const hunk = byRow.get(`${index}:${row}`);
        if (hunk)
          result.set(hunk, {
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
          });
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

/** Counts are derived from the stored body, never persisted separately. */
export function hunkLineCounts(text: string): { old: number; new: number } {
  const lines = text.split("\n");
  return {
    old: lines.filter((line) => line.startsWith("-")).length,
    new: lines.filter((line) => line.startsWith("+")).length,
  };
}

/**
 * Build the small standalone patch needed by the reference renderer.
 *
 * Several logical hunks from one comparison share a single file header.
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
    patch += `@@ -${text.oldLine},${counts.old} +${text.newLine},${counts.new} @@\n${text.diffText}`;
  }
  return patch;
}

/** Preserve absent final newlines in both the stored content and reconstructed patches. */
function patchLine(prefix: string, line: string): string {
  return prefix + line + (line.endsWith("\n") ? "" : "\n\\ No newline at end of file\n");
}
