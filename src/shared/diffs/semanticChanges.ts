import type { ChangeContent, ContextContent, FileDiffMetadata } from "@pierre/diffs";

// A replacement splits only when it reads as "a small edit, then a large new tail":
// at most 4 deleted rows and at least 20 added rows. These are tuning values, not
// derived limits. Every other replacement stays one hunk.
const maxReplacementDeletions = 4;
const minReplacementAdditions = 20;

/**
 * Partition one-sided changes and large added tails at blank lines before navigation,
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
  // The size thresholds apply only to replacements; pure additions and deletions split at any size.
  if (
    mixed &&
    (content.deletions > maxReplacementDeletions || content.additions < minReplacementAdditions)
  )
    return [content];

  // Split the side that has rows; a replacement splits its additions.
  const side = content.additions > 0 ? "addition" : "deletion";
  const start = content[`${side}LineIndex`];
  const count = content[`${side}s`];

  // Keep edge whitespace attached to changed content rather than creating a
  // whitespace-only review stop before the first paragraph or after the last.
  const cuts = paragraphStarts(file[`${side}Lines`].slice(start, start + count));
  // A cut inside the paired rows would push the remaining additions down in split view.
  // Split view pairs deletion n with addition n, so a replacement drops cuts below
  // `deletions`. `ends` holds each chunk's exclusive end offset, with `count` last.
  const ends = [...cuts.filter((line) => !mixed || line >= content.deletions), count];
  // No cuts survived, so the hunk stays whole.
  if (ends.length === 1) return [content];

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
 * The rows where a new paragraph starts, so a split keeps each blank line with the text before it.
 *
 * Returns each non-blank row that follows one or more blank rows, after the first
 * non-blank row. I.e. ["a", "", "b", "c", "", "", "d"] returns [2, 6]. Leading
 * blanks never start a paragraph, so they stay with the first chunk.
 */
function paragraphStarts(lines: string[]): number[] {
  const starts: number[] = [];
  // The index of the last non-blank row so far, or -1 before the first one.
  let previousContent = -1;
  for (let line = 0; line < lines.length; line++) {
    if (!lines[line].trim()) continue;
    // There is earlier content, and at least one blank row sits between it and this row.
    if (previousContent >= 0 && previousContent < line - 1) starts.push(line);
    previousContent = line;
  }
  return starts;
}
