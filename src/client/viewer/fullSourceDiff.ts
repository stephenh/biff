import { hydratePartialDiff, type FileDiffLoadedFiles, type FileDiffMetadata } from "@pierre/diffs";

const hydratedFiles = new WeakMap<
  FileDiffMetadata,
  { contents: FileDiffLoadedFiles; file: FileDiffMetadata }
>();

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
