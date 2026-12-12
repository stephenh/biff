import type { ChangeContent, ContextContent, FileDiffMetadata } from "@pierre/diffs";

// Keep replacements with more than four removals in one hunk. Four is a heuristic.
const maxReplacementDeletions = 4;

/**
 * Partition one-sided changes and small replacements at blank lines before navigation,
 * rendering, and hashing see them.
 *
 * Keep all removed rows with the first chunk of a mixed change. Cutting only
 * after those rows are paired preserves both unified and side-by-side coordinates.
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
 * I.e. a replacement of 2 deleted rows with 30 added rows, whose additions start new
 * paragraphs at offsets 10 and 20, gives `ends` [10, 20, 30] and three chunks:
 * 2 deletions with additions 0–9, then additions 10–19, then additions 20–29.
 */
function splitContent(
  file: FileDiffMetadata,
  content: ContextContent | ChangeContent,
): (ContextContent | ChangeContent)[] {
  if (content.type !== "change") return [content];
  const mixed = content.additions > 0 && content.deletions > 0;

  // Split the side that has rows; a replacement splits its additions.
  const side = content.additions > 0 ? "addition" : "deletion";
  const start = content[`${side}LineIndex`];
  const count = content[`${side}s`];

  // Keep edge whitespace attached to changed content rather than creating a
  // whitespace-only review stop before the first paragraph or after the last.
  const lines = file[`${side}Lines`].slice(start, start + count);
  const cuts = hunkBreaks(lines, mixed ? content.deletions : 0);
  if (!cuts.length) return [content];
  // Each chunk ends just before the next one starts. The last runs to the end of the change.
  const ends = [...cuts, count];

  return ends.map((end, index) => {
    // Each chunk runs from the previous chunk's end, or 0, up to its own end.
    const begin = index === 0 ? 0 : ends[index - 1];
    const chunk = { ...content, [`${side}LineIndex`]: start + begin, [`${side}s`]: end - begin };
    // All deletions stay in the first chunk. Later chunks are pure additions whose
    // deletion index points just past those deletions, where the old side resumes.
    if (mixed && index > 0) {
      chunk.deletions = 0;
      chunk.deletionLineIndex += content.deletions;
    }
    return chunk;
  });
}

/**
 * Find paragraph starts where Biff can split a hunk without shifting rows in split view.
 *
 * Split view pairs deletion n with addition n. Keep all those rows in the first hunk.
 * I.e. ["a", "", "b", "c", "", "", "d"] splits at [2, 6] for a pure addition,
 * but only at [6] if it replaces three lines. One-sided changes have no paired rows.
 */
export function hunkBreaks(lines: string[], pairedRows: number): number[] {
  if (pairedRows > maxReplacementDeletions || pairedRows >= lines.length) return [];
  const starts: number[] = [];
  // The index of the last non-blank row so far, or -1 before the first one.
  let previousContent = -1;
  for (let line = 0; line < lines.length; line++) {
    if (!lines[line].trim()) continue;
    // A blank line stays with the preceding paragraph. Leading blanks never start a hunk.
    if (line >= pairedRows && previousContent >= 0 && previousContent < line - 1) starts.push(line);
    previousContent = line;
  }
  return starts;
}
