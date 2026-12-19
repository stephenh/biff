import type { ChangeContent, ContextContent, FileDiffMetadata } from "@pierre/diffs";

// Look for extra stops only in long hunks, and avoid leaving tiny pieces on either side.
const longHunkLines = 25;
const minimumLines = 5;

/**
 * Split changes into review stops at blank lines and within long stretches of code.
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
  const cuts = hunkBreaks(lines, file.name);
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
 * Return the start of each review stop after the first.
 *
 * I.e. ["a", "", "b", "c", "", "", "d"] splits at [2, 6]. Blank lines stay with
 * the preceding paragraph, so consecutive blanks never create empty hunks.
 */
export function hunkBreaks(lines: string[], path: string): number[] {
  const starts: number[] = [];
  const script = /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(path);
  let line = 0;
  while (line < lines.length) {
    const first = line === 0;
    // Skip separators before measuring the paragraph. Leading blanks belong to the first stop.
    while (line < lines.length && !lines[line].trim()) line++;
    if (line === lines.length) break;
    const start = line;
    while (line < lines.length && lines[line].trim()) line++;

    // Start a hunk at each paragraph after the first. Only look for extra stops at 25+ nonblank lines.
    if (!first) starts.push(start);
    if (script && line - start >= longHunkLines) splitLongParagraph(lines, start, line, starts);
  }
  return starts;
}

/**
 * Break up long JS and TS paragraphs without parsing incomplete patch fragments.
 *
 * Leave at least five lines on each side of a cut. I.e. after a cut at 10, skip
 * a comment at 13 but allow a return at 15 if the paragraph runs through line 19.
 */
function splitLongParagraph(lines: string[], start: number, end: number, starts: number[]): void {
  // A change can start inside a JSDoc. Only count the leading comment lines in that case.
  let fragmentEnd = start;
  while (fragmentEnd < end && /^\s*\*(?:\s|$)/.test(lines[fragmentEnd])) fragmentEnd++;
  if (fragmentEnd < end && lines[fragmentEnd].trim() === "*/") fragmentEnd++;
  splitDocParagraphs(lines, start, fragmentEnd, starts);

  let last = start;
  let docStart = -1;
  for (let line = fragmentEnd; line < end; line++) {
    const text = lines[line].trim();
    let cut = line;
    if (docStart >= 0) {
      // End a standalone JSDoc after its closing line. Short docs stay with the declaration.
      if (!text.includes("*/")) continue;
      cut = line + 1;
      splitDocParagraphs(lines, docStart, cut, starts);
      const length = cut - docStart;
      docStart = -1;
      if (length < minimumLines || !text.endsWith("*/")) continue;
    } else {
      if (text.startsWith("/**") && !text.includes("*/")) docStart = line;
      else if (!text.startsWith("//") && !/^return\s*\($/.test(text)) continue;
      // Keep a run of // lines together with the code it introduces, even before a return.
      if (line > start && lines[line - 1].trimStart().startsWith("//")) continue;
    }
    if (cut - last < minimumLines || end - cut < minimumLines) continue;
    starts.push(cut);
    last = cut;
  }
  // The closing delimiter can be unchanged and outside the patch.
  if (docStart >= 0) splitDocParagraphs(lines, docStart, end, starts);
}

/**
 * Split a long JSDoc after lines containing only `*`.
 *
 * The opening and closing delimiters count toward the size when present.
 */
function splitDocParagraphs(lines: string[], start: number, end: number, starts: number[]): void {
  if (end - start < longHunkLines) return;
  let last = start;
  let hasText = false;
  // I.e. for 25 lines starting at index 0, a cut at 20 leaves exactly five lines.
  for (let line = start; line <= end - minimumLines; line++) {
    // Start on the next `* text` line so repeated separators stay with the preceding paragraph.
    if (!/^\s*\*\s+\S/.test(lines[line])) continue;
    // Ignore leading separators. I.e. five `*` lines alone don't make a paragraph.
    if (hasText && line - last >= minimumLines && lines[line - 1].trim() === "*") {
      starts.push(line);
      last = line;
    }
    hasText = true;
  }
}
