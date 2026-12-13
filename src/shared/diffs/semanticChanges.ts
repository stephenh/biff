import type { ChangeContent, ContextContent, FileDiffMetadata } from "@pierre/diffs";

/**
 * Split changes at blank lines for navigation and review progress.
 *
 * In a unified diff the removed lines precede all additions. Keep them with the first
 * added paragraph so later paragraphs can be reviewed independently.
 */
export function splitSemanticChanges(files: FileDiffMetadata[]): FileDiffMetadata[] {
  for (const file of files) {
    // Binary diffs have no text hunks; all other files can use blank-line boundaries.
    for (const section of file.hunks) {
      section.hunkContent = section.hunkContent.flatMap((content) => splitContent(file, content));
    }
  }
  return files;
}

/**
 * Use the same paragraph boundaries inside functions, tests, and unparseable patch fragments.
 *
 * I.e. replacing three lines with ["a", "", "b", "", "c"] gives `ends` [2, 4, 5].
 * The first hunk has all three deletions and "a" with its blank line. The next two
 * hunks start at "b" and "c".
 */
function splitContent(
  file: FileDiffMetadata,
  content: ContextContent | ChangeContent,
): (ContextContent | ChangeContent)[] {
  if (content.type !== "change") return [content];
  // Split the side that has rows; a replacement splits its additions.
  const side = content.additions > 0 ? "addition" : "deletion";
  const start = content[`${side}LineIndex`];
  const count = content[`${side}s`];

  // Keep edge whitespace attached to changed content rather than creating a
  // whitespace-only review stop before the first paragraph or after the last.
  const lines = file[`${side}Lines`].slice(start, start + count);
  const cuts = hunkBreaks(lines);
  if (!cuts.length) return [content];
  // Each chunk ends just before the next one starts. The last runs to the end of the change.
  const ends = [...cuts, count];

  return ends.map((end, index) => {
    // Each chunk runs from the previous chunk's end, or 0, up to its own end.
    const begin = index === 0 ? 0 : ends[index - 1];
    const chunk = { ...content, [`${side}LineIndex`]: start + begin, [`${side}s`]: end - begin };
    // In a replacement, all deletions stay in the first chunk. Later chunks are pure
    // additions whose deletion index points just past those deletions, where the old side resumes.
    if (side === "addition" && index > 0) {
      chunk.deletions = 0;
      chunk.deletionLineIndex += content.deletions;
    }
    return chunk;
  });
}

/**
 * Return the start of each paragraph after the first.
 *
 * I.e. ["a", "", "b", "c", "", "", "d"] splits at [2, 6]. Blank lines stay with
 * the preceding paragraph, so consecutive blanks never create empty hunks.
 */
export function hunkBreaks(lines: string[]): number[] {
  const starts: number[] = [];
  // The index of the last non-blank row so far, or -1 before the first one.
  let previousContent = -1;
  for (let line = 0; line < lines.length; line++) {
    if (!lines[line].trim()) continue;
    // A blank line stays with the preceding paragraph. Leading blanks never start a hunk.
    if (previousContent >= 0 && previousContent < line - 1) starts.push(line);
    previousContent = line;
  }
  return starts;
}
