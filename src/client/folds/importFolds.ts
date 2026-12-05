import type { ChangeContent, FileDiffLoadedFiles, FileDiffMetadata } from "@pierre/diffs";
import { findImportGroups, type ImportGroup } from "../../shared/diffs/importGroups";
import { firstHunkLine } from "../../shared/diffs/hunkIdentity";
import { recordFileTiming } from "../viewer/diffMetrics";

interface CachedGroups {
  hunks: FileDiffMetadata["hunks"];
  contents?: FileDiffLoadedFiles;
  groups: ImportGroup[];
}
const cache = new WeakMap<FileDiffMetadata, CachedGroups>();

/** Classify once per metadata/source version, including native full-source hydration. */
export function importGroups(
  file: FileDiffMetadata,
  contents?: FileDiffLoadedFiles,
): ImportGroup[] {
  const previous = cache.get(file);
  if (previous?.hunks === file.hunks && previous.contents === contents) return previous.groups;
  const started = performance.now();
  const groups = findImportGroups(file, contents);
  recordFileTiming(file, {
    phase: "import classification",
    durationMs: performance.now() - started,
    outcome: contents ? "full source" : "patch",
  });
  cache.set(file, { hunks: file.hunks, contents, groups });
  return groups;
}

/** Source coordinates keep expansion stable when hydration changes unified row indexes. */
export function importGroupId(group: ImportGroup): string {
  return group.keys[0];
}

/** Find a hidden region directly in metadata, without inspecting rendered rows. */
export function foldedImportAt(
  groups: ImportGroup[],
  expanded: ReadonlySet<string>,
  index: number,
): ImportGroup | undefined {
  return groups.find(
    (group) =>
      index >= group.start && index <= group.end && !group.keys.some((key) => expanded.has(key)),
  );
}

/** Locate the first hunk with business code, including mixed import/business edits. */
export function firstNonImportHunk(
  file: FileDiffMetadata,
  groups: ImportGroup[],
  expanded: ReadonlySet<string>,
  fromHunk: number,
  direction: 1 | -1 = 1,
): { index: number; hunkIndex: number } | undefined {
  const hunks: { start: number; content: ChangeContent }[] = [];
  for (const section of file.hunks) {
    let index = section.unifiedLineStart;
    for (const content of section.hunkContent) {
      if (content.type === "context") index += content.lines;
      else {
        hunks.push({ start: index, content });
        index += content.deletions + content.additions;
      }
    }
  }
  for (
    let hunkIndex = fromHunk;
    hunkIndex >= 0 && hunkIndex < hunks.length;
    hunkIndex += direction
  ) {
    const hunk = hunks[hunkIndex];
    const index = firstHunkLine(
      file,
      hunk.content,
      hunk.start,
      (index) => !foldedImportAt(groups, expanded, index),
    );
    if (index !== undefined) return { index, hunkIndex };
  }
}
