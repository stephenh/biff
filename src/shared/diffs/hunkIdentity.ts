import type { ImportGroup } from "./importGroups";
import { parsePatchFiles, type ChangeContent, type FileDiffMetadata } from "@pierre/diffs";
import { captureHunkTexts } from "./hunkText";
import { splitSemanticChanges } from "./semanticChanges";

/**
 * A review unit's content identity: one text hunk, or a file's non-text `metadata` unit.
 *
 * A run of deleted and added lines between context lines can contain several text hunks.
 * `splitSemanticChanges` divides the run at blank lines or within a long paragraph.
 * So a hunk can be smaller than a Git @@ section.
 */
export interface HunkIdentity {
  path: string;
  hash: string;
  oldLine: number;
  newLine: number;
  duplicate: boolean;
  kind?: "metadata";
}

/** A hunk in the displayed diff, plus where the viewer renders it. */
export interface RenderedHunk extends HunkIdentity {
  fileIndex: number;
  hunkIndex: number;
  start: number;
  end: number;
  selected: number;
}

/**
 * A metadata unit in the displayed diff. Entries at the same path share approvals, but
 * `fileIndex` tells `captureHunkTexts` which entry supplies this unit's mode or rename lines.
 */
export interface RenderedMetadata extends HunkIdentity {
  kind: "metadata";
  fileIndex: number;
}

/** Mixed edits still count: every changed row must belong to an import region to exclude the hunk. */
export function isImportOnly(hunk: RenderedHunk, groups: ImportGroup[]): boolean {
  for (let row = hunk.start; row <= hunk.end; row++) {
    if (!groups.some((group) => row >= group.start && row <= group.end)) return false;
  }
  return true;
}

/**
 * Parse a patch and identify its review units: text hunks and metadata units, with each unit's text
 * and the unchanged lines around it.
 *
 * `files` are the patch's files after `splitSemanticChanges`, in patch order; a hunk's `fileIndex`
 * points into them. `head` is the commit that metadata units, such as a binary change, belong to.
 * An empty patch has no files.
 */
export async function identifyPatchUnits(patch: string, head: string) {
  const { files, hunks } = await identifyPatchHunks(patch);
  const metadata = await identifyMetadata(files, head);
  return { files, hunks, metadata, texts: captureHunkTexts(files, hunks, metadata, Infinity) };
}

/** Identify text hunks in patch order without copying their contents into history records. */
export async function identifyPatchHunks(patch: string) {
  const files = splitSemanticChanges(
    patch.trim() ? parsePatchFiles(patch, undefined, true).flatMap((entry) => entry.files) : [],
  );
  const hunks = await identifyHunks(files);
  return { files, hunks };
}

/**
 * Hash changed text without indentation, context, or coordinates; duplicates retain both coordinates.
 *
 * Each hunk becomes one `RenderedHunk`. `start` and `end` are its first and
 * last 0-based unified rows; `oldLine` and `newLine` are the old and new line
 * numbers at its first row. `hunkIndex` counts hunks across the whole
 * file, not within Git's @@ sections. I.e. a hunk at row 8 with 2 deletions and 1
 * addition has `start` 8 and `end` 10.
 */
export async function identifyHunks(files: FileDiffMetadata[]): Promise<RenderedHunk[]> {
  const pending: Promise<RenderedHunk>[] = [];
  files.forEach((file, fileIndex) => {
    let hunkIndex = 0;
    for (const section of file.hunks) {
      // Three cursors move together: old line, new line and unified row.
      let oldLine = section.deletionStart;
      let newLine = section.additionStart;
      let start = section.unifiedLineStart;
      for (const content of section.hunkContent) {
        if (content.type === "context") {
          oldLine += content.lines;
          newLine += content.lines;
          start += content.lines;
          continue;
        }
        const deleted = file.deletionLines.slice(
          content.deletionLineIndex,
          content.deletionLineIndex + content.deletions,
        );
        const added = file.additionLines.slice(
          content.additionLineIndex,
          content.additionLineIndex + content.additions,
        );
        const hunk = {
          path: file.name,
          oldLine,
          newLine,
          fileIndex,
          hunkIndex: hunkIndex++,
          start,
          // Inclusive: the hunk's deletions and additions fill this many rows from `start`.
          end: start + content.deletions + content.additions - 1,
          // Every hunk has at least one row, so a first hunk line always exists.
          selected: firstHunkLine(file, content, start)!,
          duplicate: false,
        };
        pending.push(
          crypto.subtle
            .digest("SHA-256", new TextEncoder().encode(hunkHashInput(deleted, added)))
            .then((hash) => ({
              ...hunk,
              hash: Array.from(new Uint8Array(hash), (byte) =>
                byte.toString(16).padStart(2, "0"),
              ).join(""),
            })),
        );
        oldLine += content.deletions;
        newLine += content.additions;
        start += content.deletions + content.additions;
      }
    }
  });
  const hunks = await Promise.all(pending);
  // Count hunks by file and hash. When the same normalized edit appears twice in
  // one file, the hash alone cannot tell them apart, so both are marked `duplicate`
  // and matching also compares their line numbers. I.e. two identical
  // `+console.log(x);` lines in a.ts are both duplicates; one in b.ts is not.
  const counts = new Map<string, number>();
  for (const hunk of hunks)
    counts.set(`${hunk.path}:${hunk.hash}`, (counts.get(`${hunk.path}:${hunk.hash}`) ?? 0) + 1);
  return hunks.map((hunk) => ({
    ...hunk,
    duplicate: counts.get(`${hunk.path}:${hunk.hash}`)! > 1,
  }));
}

/**
 * One metadata unit for each file with a change that isn't text: a rename, a mode change, a binary
 * or empty file, or a new or deleted file with an unusual mode.
 *
 * The reader approves it on its own, apart from the file's text hunks. Its hash covers the paths,
 * type and modes. It covers the blob IDs only when the file has no text hunks, so editing a renamed
 * file's text doesn't undo the rename's approval. `head` stands in for the blobs of a file whose
 * diff names none.
 */
export async function identifyMetadata(
  files: FileDiffMetadata[],
  head?: string,
): Promise<RenderedMetadata[]> {
  const selected = files.flatMap((file, fileIndex) => {
    const hasMetadata =
      file.prevName ||
      file.prevMode ||
      !file.hunks.length ||
      ((file.type === "new" || file.type === "deleted") && file.mode && file.mode !== "100644");
    return hasMetadata ? [{ file, fileIndex }] : [];
  });
  return Promise.all(
    selected.map(async (entry) => {
      const { file, fileIndex } = entry;
      // Text changes must not invalidate approval of an unchanged rename or executable bit.
      const blobs = file.hunks.length
        ? undefined
        : [
            file.prevObjectId,
            file.newObjectId,
            !file.prevObjectId && !file.newObjectId ? head : undefined,
          ];
      const bytes = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(
          JSON.stringify([file.prevName, file.type, file.prevMode, file.mode, blobs]),
        ),
      );
      return {
        path: file.name,
        fileIndex,
        kind: "metadata" as const,
        hash: Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join(
          "",
        ),
        oldLine: 0,
        newLine: 0,
        duplicate: false,
      };
    }),
  );
}

/**
 * The row the cursor lands on in a hunk: its first visible non-blank addition, or its first
 * visible addition when they're all blank. Only a hunk with no visible addition lands on its
 * deletions, the same way. So a blank-only edit is still reachable.
 *
 * `start` is the hunk's first unified row. Deletions fill rows `start` onward and
 * additions follow them, so the additions start at `start + deletions`. Returns
 * undefined only when neither side has a visible row. I.e. a hunk at row 8 with
 * 2 deletions and additions ["", "x"] returns row 11.
 */
export function firstHunkLine(
  file: FileDiffMetadata,
  content: ChangeContent,
  start: number,
  visible?: (index: number) => boolean,
): number | undefined {
  // Try additions first, then deletions. `source` indexes each side's line array.
  const ranges = [
    {
      start: start + content.deletions,
      count: content.additions,
      lines: file.additionLines,
      source: content.additionLineIndex,
    },
    {
      start,
      count: content.deletions,
      lines: file.deletionLines,
      source: content.deletionLineIndex,
    },
  ];
  for (const range of ranges) {
    // The first visible row on this side, kept in case every visible row is blank.
    let first: number | undefined;
    for (let offset = 0; offset < range.count; offset++) {
      const index = range.start + offset;
      if (visible && !visible(index)) continue;
      first ??= index;
      if (range.lines[range.source + offset].trim()) return index;
    }
    // Do not jump into collapsed deletions just because the additions are all blank.
    if (first !== undefined) return first;
  }
}

/** The text without each line's leading tabs and spaces. Other whitespace and line breaks stay. */
export function normalizeIndentation(text: string): string {
  return text.replace(/^[\t ]+/gm, "");
}

/**
 * The text a hunk's hash is computed from. Live diffs and the migrations that rehash saved text
 * both use it, so they agree.
 */
export function hunkHashInput(deleted: string[], added: string[]): string {
  return JSON.stringify([deleted.map(normalizeIndentation), added.map(normalizeIndentation)]);
}

/** A string key for one hunk identity, with its coordinates even when the edit is unique. */
export function hunkKey(hunk: HunkIdentity): string {
  return JSON.stringify([
    hunk.path,
    hunk.kind ?? "",
    hunk.hash,
    hunk.oldLine,
    hunk.newLine,
    hunk.duplicate,
  ]);
}

/**
 * Whether two identities are the same edit: same path, kind and hash.
 *
 * When either one is a duplicate, the old and new lines must match too. I.e. a duplicate saved at
 * line 10 doesn't match the same text at line 40, even after the other copy is gone.
 */
export function matchesHunk(saved: HunkIdentity, current: HunkIdentity): boolean {
  return (
    saved.kind === current.kind &&
    saved.path === current.path &&
    saved.hash === current.hash &&
    (!(saved.duplicate || current.duplicate) ||
      (saved.oldLine === current.oldLine && saved.newLine === current.newLine))
  );
}
