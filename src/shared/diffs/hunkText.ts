import type { FileDiffMetadata } from "@pierre/diffs";
import type { RenderedHunk, RenderedMetadata, HunkIdentity } from "./hunkIdentity";

export interface HunkText {
  diffText: string;
  oldLine: number;
  newLine: number;
  /** The unchanged lines above and below the hunk, or undefined when it has none or they weren't captured. */
  before?: string[];
  after?: string[];
}

/** One text hunk or metadata unit of a file, with everything `renderPatch` needs to draw it. */
export interface PatchHunk extends HunkText {
  path: string;
  kind?: "metadata";
}

/**
 * Each hunk's and metadata unit's diff text, for the history pane to show later.
 *
 * A text hunk's `diffText` is its deleted and added lines, without an @@ header, because the
 * header's line numbers belong to one comparison; `oldLine` and `newLine` record them for it. A
 * metadata unit's text is its rename, mode and index lines. I.e. a hunk replacing old line 4
 * with two lines gives `"-a\n+b\n+c\n"`, with `oldLine` 4.
 *
 * `contextLines` is how many unchanged lines to keep on each side. Two hunks split the lines
 * between them, so with `Infinity`, each of the patch's unchanged lines belongs to one hunk.
 */
export function captureHunkTexts(
  files: FileDiffMetadata[],
  hunks: RenderedHunk[],
  metadata: RenderedMetadata[] = [],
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
  }
  for (const unit of metadata) {
    const file = files[unit.fileIndex];
    const lines: string[] = [];
    const wholeFile = file.type === "new" || file.type === "deleted";
    if (file.prevName) lines.push(`rename from ${file.prevName}`, `rename to ${file.name}`);
    if (file.prevMode) lines.push(`old mode ${file.prevMode}`, `new mode ${file.mode}`);
    else if (file.type === "new") lines.push(`new file mode ${file.mode ?? "100644"}`);
    else if (file.type === "deleted") lines.push(`deleted file mode ${file.mode ?? "100644"}`);
    if (file.prevObjectId && file.newObjectId) {
      // Git writes an unchanged mode here. `identifyMetadata` hashes it, so a rebuilt patch needs it.
      const mode = file.mode && !file.prevMode && !wholeFile ? ` ${file.mode}` : "";
      lines.push(`index ${file.prevObjectId}..${file.newObjectId}${mode}`);
    }
    result.set(unit, {
      diffText: lines.join("\n") + (lines.length ? "\n" : ""),
      oldLine: 0,
      newLine: 0,
    });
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
 * Rebuild a PR's patch from its saved hunks.
 *
 * Parsing the result gives the same files, hunks and line numbers as GitHub's patch. Pass hunks that
 * hold all of the patch's unchanged lines, as `captureHunkTexts` returns with `Infinity`. The result
 * leaves out what Biff doesn't show: blob IDs, and the function name after `@@`.
 */
export function renderPatch(hunks: PatchHunk[]): string {
  const byPath = new Map<string, PatchHunk[]>();
  for (const hunk of hunks) {
    const group = byPath.get(hunk.path);
    if (group) group.push(hunk);
    else byPath.set(hunk.path, [hunk]);
  }
  // Git orders a patch's files by path.
  return [...byPath.keys()]
    .sort()
    .map((path) => renderPath(path, byPath.get(path)!))
    .join("");
}

/**
 * The patch of one path, which is usually one file entry.
 *
 * Git writes two entries when a path changes type. I.e. replacing the symlink `link` with a regular
 * file gives an entry that deletes `link`, then an entry that adds it.
 */
function renderPath(path: string, hunks: PatchHunk[]): string {
  const metadata = hunks.filter((hunk) => hunk.kind === "metadata").map((hunk) => hunk.diffText);
  const changes = hunks.filter((hunk) => hunk.kind !== "metadata");
  const headers = {
    deleted: metadata.find((text) => text.startsWith("deleted file mode ")),
    added: metadata.find((text) => text.startsWith("new file mode ")),
    changed: metadata.find((text) => !/^(?:deleted|new) file mode /.test(text)),
  };

  // Biff saves no metadata for a file added or deleted with the usual mode, so its hunks have to
  // show it. A whole-file hunk has no lines on one side and no unchanged lines around it.
  // I.e. both hunks of a new file start at old line 0, while an insertion at the top of an
  // existing file also starts at 0, but has unchanged lines after it.
  const added = changes.filter((hunk) => hunk.oldLine === 0 && !hunkLineCounts(hunk.diffText).old);
  const deleted = changes.filter(
    (hunk) => hunk.newLine === 0 && !hunkLineCounts(hunk.diffText).new,
  );
  const wholeFile =
    headers.changed === undefined &&
    added.length + deleted.length === changes.length &&
    !changes.some((hunk) => hunk.before?.length || hunk.after?.length);
  if (!wholeFile) return renderEntry(path, headers.changed ?? "", changes);

  if (deleted.length) headers.deleted ??= "deleted file mode 100644\n";
  if (added.length) headers.added ??= "new file mode 100644\n";
  return (
    (headers.deleted ? renderEntry(path, headers.deleted, deleted) : "") +
    (headers.added ? renderEntry(path, headers.added, added) : "")
  );
}

/** One file entry: its `diff --git` line, its metadata lines, and its `@@` sections. */
function renderEntry(path: string, metadata: string, hunks: PatchHunk[]): string {
  let header = `diff --git ${JSON.stringify(`a/${path}`)} ${JSON.stringify(`b/${path}`)}\n`;
  // A patch parser ignores the rename lines without a similarity. Git leaves out the blob IDs when
  // the content didn't change. Biff doesn't save the percentage of a partial match, so use 50%.
  if (metadata.startsWith("rename from "))
    header += `similarity index ${metadata.includes("\nindex ") || hunks.length ? 50 : 100}%\n`;
  return header + metadata + renderSections(hunks);
}

/** The `@@` sections of one file. Hunks whose lines touch share a section, as in Git's patch. */
function renderSections(hunks: PatchHunk[]): string {
  const sections: { oldStart: number; newStart: number; old: number; new: number; text: string }[] =
    [];
  // The deletions and additions since the last unchanged line. Biff splits one change into several
  // hunks, such as "-a +b" and "+c", and a patch lists all of a change's deletions first.
  let removed = "";
  let added = "";
  const ordered = [...hunks].sort((a, b) => a.newLine - b.newLine || a.oldLine - b.oldLine);
  for (const hunk of ordered) {
    const counts = hunkLineCounts(hunk.diffText);
    const before = hunk.before ?? [];
    const after = hunk.after ?? [];
    // A side without lines names the line before the hunk, so its next line is one later.
    // I.e. an insertion after old line 10 with two unchanged lines above it starts at 10 + 1 - 2 = 9.
    const oldStart = hunk.oldLine + Number(!counts.old) - before.length;
    const newStart = hunk.newLine + Number(!counts.new) - before.length;
    const last = sections.at(-1);
    let section = last;
    if (!last || oldStart !== last.oldStart + last.old || newStart !== last.newStart + last.new) {
      finishChange();
      section = { oldStart, newStart, old: 0, new: 0, text: "" };
      sections.push(section);
    }

    if (before.length) finishChange();
    section!.text += before.map((line) => patchLine(" ", line)).join("");
    // The deletions end where the first added line starts.
    const split = hunk.diffText.startsWith("+") ? 0 : hunk.diffText.indexOf("\n+") + 1;
    const end = split || (counts.old ? hunk.diffText.length : 0);
    removed += hunk.diffText.slice(0, end);
    added += hunk.diffText.slice(end);
    if (after.length) finishChange();
    section!.text += after.map((line) => patchLine(" ", line)).join("");
    section!.old += before.length + counts.old + after.length;
    section!.new += before.length + counts.new + after.length;
  }
  finishChange();
  return sections
    .map((section) => {
      // A side of the section without lines names the line before it again, which undoes the + 1 above.
      // I.e. a new file has no old lines, so its section starts with `@@ -0,0 +1,3 @@`.
      const oldStart = section.oldStart - Number(!section.old);
      const newStart = section.newStart - Number(!section.new);
      return `@@ -${oldStart},${section.old} +${newStart},${section.new} @@\n${section.text}`;
    })
    .join("");

  /** Append the collected deletions and additions to the current section. */
  function finishChange() {
    const section = sections.at(-1);
    if (section) section.text += removed + added;
    removed = "";
    added = "";
  }
}

/**
 * One patch line.
 *
 * A line without a final newline gets the "\\ No newline at end of file" marker.
 */
function patchLine(prefix: string, line: string): string {
  return prefix + line + (line.endsWith("\n") ? "" : "\n\\ No newline at end of file\n");
}
