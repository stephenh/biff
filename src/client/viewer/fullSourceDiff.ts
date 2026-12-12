import {
  hydratePartialDiff,
  parseDiffFromFile,
  type FileDiffLoadedFiles,
  type FileDiffMetadata,
} from "@pierre/diffs";

const hydratedFiles = new WeakMap<
  FileDiffMetadata,
  { contents: FileDiffLoadedFiles; file: FileDiffMetadata }
>();

const completeNewFiles = new WeakMap<FileDiffMetadata, FileDiffMetadata>();

/**
 * Whether Pierre can fill in this file's omitted source: a partial diff of a changed or renamed
 * file.
 */
export function canLoadDiffSource(file: FileDiffMetadata): boolean {
  return (
    Boolean(file.isPartial) &&
    file.hunks.length > 0 &&
    (file.type === "change" || file.type === "rename-changed")
  );
}

/**
 * The file with its full source filled in, for syntax highlighting; the review's hunks are
 * unchanged.
 *
 * A partial hunk may start inside a template literal or comment. Pierre must tokenize
 * the full source, even when its native viewport keeps unchanged lines collapsed.
 */
export function fullSourceDiff(
  file: FileDiffMetadata,
  contents?: FileDiffLoadedFiles,
): FileDiffMetadata {
  if (!canLoadDiffSource(file) || !contents?.newFile || !contents.oldFile) return file;
  const cached = hydratedFiles.get(file);
  if (cached?.contents === contents) return cached.file;

  const hydrated = hydratePartialDiff("clone", file, contents);
  hydratedFiles.set(file, { contents, file: hydrated });
  return hydrated;
}

/**
 * Whether the reader can edit this file's new side in the diff.
 *
 * The editor needs the new file's full text: a diff whose source can load, or a new file, whose
 * patch holds every line. A deleted file has no text in the working copy.
 */
export function canEditDiff(file: FileDiffMetadata): boolean {
  if (file.type === "deleted" || !file.hunks.length) return false;
  return file.type === "new" || !file.isPartial || canLoadDiffSource(file);
}

/**
 * The diff the editor attaches to, which Pierre requires to be complete.
 *
 * A changed file is complete once its source has loaded. Pierre marks a new file parsed from a
 * patch as partial although its hunk holds every line, so this builds its diff from those lines.
 */
export function editableDiff(
  file: FileDiffMetadata,
  contents?: FileDiffLoadedFiles,
): FileDiffMetadata {
  if (file.type !== "new" || !file.isPartial) return fullSourceDiff(file, contents);
  const cached = completeNewFiles.get(file);
  if (cached) return cached;

  const complete = parseDiffFromFile(null, {
    name: file.name,
    contents: file.additionLines.join(""),
  });
  completeNewFiles.set(file, complete);
  return complete;
}
