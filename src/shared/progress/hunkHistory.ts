import { diffArrays } from "diff";
import type { FileDiffMetadata } from "@pierre/diffs";
import { hunkLineCounts, type HunkText } from "../diffs/hunkText";
import type { HunkIdentity } from "../diffs/hunkIdentity";
import type { ReviewLine } from "../discussions/discussion";

export interface Comparison {
  head: string;
  base: string;
}
export interface SeenHunk extends HunkIdentity {
  seenAt: string;
  present: boolean;
}
export interface SeenHunks extends Comparison {
  hunks: SeenHunk[];
}

export interface HunkObservation extends HunkText {
  id: number;
  hunkId: string;
  path: string;
  kind: string;
  head: string;
  base: string;
  observedAt: string | null;
}
export interface HunkHistory {
  observations: HunkObservation[];
  /** How many seen hunks have no saved text, such as hunks from before Biff saved hunk text. */
  missing: number;
}
export interface HunkHistoryVersion {
  head: string;
  base: string;
  observedAt: string | null;
  hunks: HunkObservation[];
}
export interface HunkHistoryGroup {
  start: number;
  end: number;
  versions: HunkHistoryVersion[];
}

/**
 * Group intersecting source ranges, then collect each comparison's hunks into a version.
 *
 * These are approximate regions, not ancestry. I.e. ranges 10–20, 18–25, and 24–30
 * become one group 10–30 even if the first and last hunks do not overlap directly.
 */
export function groupHunkHistory(observations: HunkObservation[]): HunkHistoryGroup[] {
  const regions = observations
    .map((hunk) => {
      const counts = hunkLineCounts(hunk.diffText);
      const start = counts.new ? hunk.newLine : hunk.oldLine;
      return { hunk, start, end: start + Math.max(1, counts.new || counts.old) - 1 };
    })
    .sort((a, b) => a.start - b.start || a.end - b.end || a.hunk.id - b.hunk.id);
  const groups: (HunkHistoryGroup & { observations: HunkObservation[] })[] = [];
  for (const region of regions) {
    let group = groups.at(-1);
    if (!group || region.start > group.end) {
      group = { start: region.start, end: region.end, versions: [], observations: [] };
      groups.push(group);
    }
    group.end = Math.max(group.end, region.end);
    group.observations.push(region.hunk);
  }
  for (const group of groups) {
    const versions = new Map<string, HunkHistoryVersion>();
    for (const hunk of group.observations.sort(
      (a, b) => (a.observedAt ?? "").localeCompare(b.observedAt ?? "") || a.id - b.id,
    )) {
      const key = `${hunk.head}:${hunk.base}`;
      let version = versions.get(key);
      if (!version) {
        version = { head: hunk.head, base: hunk.base, observedAt: hunk.observedAt, hunks: [] };
        versions.set(key, version);
      }
      version.hunks.push(hunk);
    }
    group.versions = [...versions.values()];
    for (const version of group.versions)
      version.hunks.sort((a, b) => a.newLine - b.newLine || a.oldLine - b.oldLine || a.id - b.id);
    // Unrelated pushes can observe the same region repeatedly. Keep a returning version
    // after an intervening edit, but do not make readers page through unchanged content.
    group.versions = group.versions.filter(
      (version, index, all) =>
        index === 0 || versionSignature(version) !== versionSignature(all[index - 1]),
    );
  }
  return groups.map((group) => ({ start: group.start, end: group.end, versions: group.versions }));
}

/**
 * A historical version's code beside today's code for the same region.
 *
 * `unmatched` means no current hunk shares a line with the version, because the code was removed
 * or rewritten. The pane then shows the old hunk as it was.
 */
export type CurrentComparison =
  | {
      status: "compared";
      /** A one-file patch from the historical code to the current code, with every line as context. */
      patch: string;
      /** False when both sides hold the same code, such as after a push that only rebased. */
      changed: boolean;
      /** False when either side spans separate hunks, so line numbers after the first hunk are wrong. */
      numbered: boolean;
      /** Where the matched current code starts, so a click can select it in the main pane. */
      current: ReviewLine;
    }
  | { status: "unmatched" };

/**
 * Diff a historical version's code against the current hunks for the same region.
 *
 * Both sides are hunks, so this compares the lines each hunk leaves in the file: its added lines.
 * I.e. an old hunk adding `retries: 3` and a current hunk adding `retries: 5` give `-retries: 3`
 * and `+retries: 5`. When neither side adds lines, such as two versions of a removal, it compares
 * the deleted lines instead, numbered by the old file.
 *
 * Saved hunks have no ancestry, so a current hunk belongs to the region when it shares a
 * distinctive line with the version. Position alone isn't trusted: a reverted hunk would otherwise
 * be compared with an unrelated neighbour. Returns undefined for a version with only rename or
 * mode changes, which have no code lines to compare.
 */
export function compareToCurrent(
  path: string,
  version: HunkHistoryVersion,
  current: FileDiffMetadata,
): CurrentComparison | undefined {
  const before = version.hunks.filter((hunk) => hunk.kind !== "metadata").map(savedChange);
  if (before.length === 0) return undefined;

  // Match on lines long enough to be distinctive: `}` and blank lines appear in every hunk.
  const distinctive = new Set(
    before
      .flatMap((change) => [...change.added, ...change.deleted])
      .map((line) => line.trim())
      .filter((line) => line.length >= 4),
  );
  const after = currentChanges(current).filter((change) =>
    [...change.added, ...change.deleted].some((line) => distinctive.has(line.trim())),
  );
  if (after.length === 0) return { status: "unmatched" };

  // Compare added lines, unless neither side adds any.
  const adds = [...before, ...after].some((change) => change.added.length > 0);
  const oldLines = before.flatMap((change) => (adds ? change.added : change.deleted));
  const newLines = after.flatMap((change) => (adds ? change.added : change.deleted));

  // Keep every line as context: hunks are short, and the reader wants to see the whole region.
  const body = diffArrays(oldLines, newLines).flatMap((part) =>
    part.value.map((line) => `${part.added ? "+" : part.removed ? "-" : " "}${line}\n`),
  );

  // Each side counts from its first hunk's line in its own file: the old head's file on the left,
  // today's on the right. I.e. `@@ -40,2 +43,2 @@` compares old lines 40–41 with current 43–44.
  // A unified-diff header names line 0 for an empty side, like `@@ -0,0 +43,2 @@`.
  const oldStart = oldLines.length ? (adds ? before[0].newLine : before[0].oldLine) : 0;
  const newStart = adds ? after[0].newLine : after[0].oldLine;
  const header = `@@ -${oldStart},${oldLines.length} +${newLines.length ? newStart : 0},${newLines.length} @@\n`;
  const oldPath = JSON.stringify(`a/${path}`);
  const newPath = JSON.stringify(`b/${path}`);
  return {
    status: "compared",
    patch: `diff --git ${oldPath} ${newPath}\n--- ${oldPath}\n+++ ${newPath}\n${header}${body.join("")}`,
    changed: body.some((line) => !line.startsWith(" ")),
    numbered: before.length === 1 && after.length === 1,
    current: { path, line: newStart, side: adds ? "RIGHT" : "LEFT" },
  };
}

/** Once grouped, source movement alone does not make a new version of the edits. */
function versionSignature(version: HunkHistoryVersion): string {
  return JSON.stringify(version.hunks.map((hunk) => [hunk.kind, hunk.diffText]));
}

/** One run of deleted and added lines, without their newlines, and the lines it starts at. */
interface LineChange {
  deleted: string[];
  added: string[];
  oldLine: number;
  newLine: number;
}

// Include indentation and trailing spaces so `  * text` and ` // text` both leave `text`.
// The marker must be followed by whitespace or the end of the line. That lets us skip
// a bare `*` or `//` on a blank comment line without stripping `*/` or `///`.
const blockCommentPrefix = /^\s*\*(?:\s+|$)/;
const lineCommentPrefix = /^\s*\/\/(?:\s+|$)/;

/** Return the shared comment prefix if every nonblank line starts with the same marker. */
export function commentPrefix(lines: string[]): RegExp | undefined {
  return [blockCommentPrefix, lineCommentPrefix].find((pattern) =>
    lines.every((line) => !line.trim() || pattern.test(line)),
  );
}

/**
 * Only compare across line breaks when the text reads like a sentence.
 *
 * Look for four consecutive words across line breaks. Allow a short line like
 * "slab.", but keep statements, assignments and field declarations line-based.
 * I.e. a long description inside a type doesn't turn the entire type into prose.
 */
export function isProse(lines: string[]): boolean {
  for (const line of lines) {
    const text = line.trim();
    if (!text) continue;

    // A brace, equals sign or pipe anywhere, or a semicolon at the end, suggests code.
    if (/[{}=|]|;$/.test(text)) return false;

    // Look for a space between words: a Unicode letter (\p{L}) or number (\p{N}),
    // then one or more spaces and a letter. I.e. "2 options" matches at "2 o".
    // Also accept a whole line of letters with optional punctuation, like "slab."
    if (!/[\p{L}\p{N}] +\p{L}/u.test(text) && !/^\p{L}+[.,!?]?$/u.test(text)) return false;
  }

  // Look for four words across line breaks. The first \p{L} matches only the last
  // letter of the first word. (?:...) groups whitespace (\s+) and letters (\p{L}+)
  // so {3} repeats that pair three times. I.e. ["one row", "per option"] matches "e row per option".
  return /\p{L}(?:\s+\p{L}+){3}/u.test(lines.join(" "));
}

/**
 * A saved hunk's deleted and added lines.
 *
 * `diffText` holds only `-` and `+` lines, plus a `\` marker after a line without a final newline,
 * which carries no code and is skipped.
 */
export function savedChange(hunk: HunkText): LineChange {
  const lines = hunk.diffText.split("\n");
  return {
    deleted: lines.filter((line) => line.startsWith("-")).map((line) => line.slice(1)),
    added: lines.filter((line) => line.startsWith("+")).map((line) => line.slice(1)),
    oldLine: hunk.oldLine,
    newLine: hunk.newLine,
  };
}

/**
 * Every run of deleted and added lines in the displayed file.
 *
 * A change's `additionLineIndex` counts from the start of `additionLines`, which may hold the whole
 * file or only the patch's lines. So its new line is its @@ section's start plus its offset into
 * that section. I.e. a section starting at line 40 with index 100, and a change at index 103, start
 * at line 43. Its old line works the same way on the deletion side.
 */
export function currentChanges(file: FileDiffMetadata): LineChange[] {
  return file.hunks.flatMap((section) =>
    section.hunkContent.flatMap((content) =>
      content.type === "change"
        ? [
            {
              deleted: file.deletionLines
                .slice(content.deletionLineIndex, content.deletionLineIndex + content.deletions)
                .map((line) => line.replace(/\n$/, "")),
              added: file.additionLines
                .slice(content.additionLineIndex, content.additionLineIndex + content.additions)
                .map((line) => line.replace(/\n$/, "")),
              oldLine:
                section.deletionStart + content.deletionLineIndex - section.deletionLineIndex,
              newLine:
                section.additionStart + content.additionLineIndex - section.additionLineIndex,
            },
          ]
        : [],
    ),
  );
}
