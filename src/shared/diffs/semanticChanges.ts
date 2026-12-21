import type { ChangeContent, ContextContent, FileDiffMetadata } from "@pierre/diffs";

// Only inferred boundaries have size limits. Authors mark paragraph breaks explicitly.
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

    // Start a hunk at each paragraph after the first.
    if (!first) starts.push(start);
    if (script) splitScriptParagraph(lines, start, line, starts);
  }
  return starts;
}

/**
 * Separate JSDoc paragraphs and declarations, and infer extra review stops in long blocks.
 */
function splitScriptParagraph(lines: string[], start: number, end: number, starts: number[]): void {
  // An unchanged opener can fall outside the changed lines. A generator like *items() also
  // starts with a star, so only treat a leading run of comment markers as a fragment.
  let line = start;
  while (line < end && /^\s*\*(?:\s|\/|$)/.test(lines[line])) {
    if (lines[line++].includes("*/")) break;
  }
  splitDocParagraphs(lines, start, line, end, starts);

  const inferStops = end - start >= longHunkLines;
  let lastInferred = start;
  let docStart = -1;
  for (; line < end; line++) {
    const text = lines[line].trim();
    let cut = line;
    if (docStart >= 0) {
      if (!text.includes("*/")) continue;
      cut = line + 1;
      splitDocParagraphs(lines, docStart, cut, end, starts);
      const length = cut - docStart;
      docStart = -1;
      // Saved reviews can split hunks but can't merge them. Keep the old spacing for inferred
      // stops so a new break after a short comment doesn't erase a nearby stop.
      if (length < minimumLines || !text.endsWith("*/")) continue;
    } else {
      if (text.startsWith("/**") && !text.includes("*/")) docStart = line;
      else if (!text.startsWith("//") && !/^return\s*\($/.test(text)) continue;
      // Keep consecutive // comments with the following code, even before a return.
      if (line > start && lines[line - 1].trimStart().startsWith("//")) continue;
    }
    if (!inferStops || cut - lastInferred < minimumLines || end - cut < minimumLines) continue;
    if (starts.at(-1) !== cut) starts.push(cut);
    lastInferred = cut;
  }
  // The closing delimiter can be unchanged and outside the patch.
  if (docStart >= 0) splitDocParagraphs(lines, docStart, end, end, starts);
}

/** Keep blank `*` lines with the preceding paragraph, just like ordinary blank lines. */
function splitDocParagraphs(
  lines: string[],
  start: number,
  end: number,
  blockEnd: number,
  starts: number[],
): void {
  let hasText = false;
  for (let line = start; line < end; line++) {
    // A summary can start on the opening line. Bare delimiters and leading separators
    // stay with the first paragraph, and the closing delimiter stays with the last.
    const text = lines[line].trim();
    if (text === "/**" || text === "*" || text.startsWith("*/")) continue;
    if (hasText && lines[line - 1].trim() === "*") starts.push(line);
    hasText = true;
  }
  // If code shares the closing line, keep it with the rest of the declaration.
  if (end > start && end < blockEnd && lines[end - 1].trimEnd().endsWith("*/")) starts.push(end);
}
