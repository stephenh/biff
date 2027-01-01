import type { FileDiffMetadata } from "@pierre/diffs";
import type { ReviewLine } from "../../shared/reviews/reviewThreads";
import { lineText } from "../navigation/navigation";

export type RephraseScope = "line" | "sentence" | "comment";

interface CommentParagraph {
  lines: string[];
  focusIndex: number;
}

const rephrasePrefix = "Rephrase as:\n\n";
// Markdown bullet lists start with `* `, so do not strip leading `*` markers in Markdown files.
const markdownPath = /\.(?:mdx?|markdown)$/i;
const lineCommentPattern = /^\s*\/\/\s*/;
const blockOpenPattern = /^\s*\/\*\*?\s*/;
const blockClosePattern = /\s*\*\/\s*$/;
// Require whitespace or end-of-line after `*` so JS generator methods like `*items()` do not match.
const blockStarPattern = /^\s*\*(?:\s+|$)/;
// Match Markdown/comment bullets (`- `, `* `, `+ `) and numbered items (`1. `, `1) `).
const listItemPattern = /^(?:[-*+]\s|\d+[.)]\s)/;
const jsdocTagPattern = /^@[a-zA-Z]/;
const abbreviationPattern = /(?:^|[\s(])(?:i\.e|e\.g|etc|vs|cf|approx)\.$/i;
const closingPunctuation = /["')\]}]/;

/**
 * Build a rephrase comment from the focused diff line at the requested scope.
 *
 * - `"line"` uses only the focused line, stripping comment markers when it is a comment.
 * - `"comment"` unwraps the current `//`, block, or JSDoc paragraph onto one line. It stops at
 *   blank comment separators, bullet items, and JSDoc `@tags`.
 * - `"sentence"` takes every sentence in that paragraph that touches the focused line.
 *
 * Non-comment lines use their trimmed text for all scopes. Returns undefined on blank lines and
 * empty comment separators such as a bare `//` or `*`.
 *
 * Calls `onOmitted` when the comment may continue on a line that `file` leaves out. I.e. the comment
 * starts above the hunk, and the file's source hasn't loaded.
 */
export function rephraseFromLine(
  file: FileDiffMetadata,
  location: ReviewLine,
  scope: RephraseScope = "comment",
  onOmitted?: () => void,
): string | undefined {
  const read = (line: number) => {
    const text = readLine(file, location, line);
    if (text === undefined && line >= 1 && file.isPartial) onOmitted?.();
    return text;
  };
  const current = read(location.line);
  if (current === undefined) return undefined;

  const isLineComment = lineCommentPattern.test(current);
  const allowStar = !markdownPath.test(file.name);
  const isBlockComment =
    !isLineComment && isBlockCommentAt(read, location.line, current, allowStar);

  if (scope === "line") {
    const text = isLineComment
      ? stripLineComment(current)
      : isBlockComment
        ? stripBlockCommentLine(current, allowStar)
        : current.trim();
    return text ? formatRephrase(text) : undefined;
  }

  let paragraph: CommentParagraph | undefined;
  if (isLineComment) paragraph = lineCommentParagraph(read, location.line, current);
  else if (isBlockComment)
    paragraph = blockCommentParagraph(read, location.line, current, allowStar);
  else {
    const trimmed = current.trim();
    if (trimmed) paragraph = { lines: [trimmed], focusIndex: 0 };
  }
  if (!paragraph) return undefined;

  return formatRephrase(
    scope === "sentence" ? sentencesTouchingFocus(paragraph) : paragraph.lines.join(" "),
  );
}

/**
 * Build a rephrase comment from selected diff text, stripping comment markers and unwrapping prose.
 *
 * Plain code selections keep their line breaks. When a selection contains `//` or block-comment
 * markers, strip those markers and join each paragraph onto one line. Pass `path` so Markdown
 * `*` bullets stay intact. Returns undefined when the stripped text is empty.
 */
export function rephraseFromSelection(text: string, path: string): string | undefined {
  const lines = text.split(/\r?\n/);
  const allowStar = !markdownPath.test(path);
  const read = (index: number) => lines[index];
  const blockLines = lines.map((line, index) => isBlockCommentAt(read, index, line, allowStar));
  const hasCommentMarker = lines.some(
    (line, index) => lineCommentPattern.test(line) || blockLines[index],
  );

  if (!hasCommentMarker) {
    const trimmed = text.trim();
    return trimmed ? formatRephrase(trimmed) : undefined;
  }

  const cleaned = lines.map((line, index) => {
    if (lineCommentPattern.test(line)) return stripLineComment(line);
    if (blockLines[index]) return stripBlockCommentLine(line, allowStar);
    return line.trim();
  });
  const unwrapped = unwrapParagraphs(cleaned);
  return unwrapped ? formatRephrase(unwrapped) : undefined;
}

/** Format extracted comment or code text with the rephrase prompt prefix. */
function formatRephrase(text: string): string {
  return `${rephrasePrefix}${text}`;
}

/** Read one source line on the same side as `location`, or return undefined when `file` omits it. */
function readLine(file: FileDiffMetadata, location: ReviewLine, line: number): string | undefined {
  if (line < 1) return undefined;
  return lineText(file, { path: location.path, side: location.side, line });
}

/** Strip a leading `//` marker and its surrounding whitespace from a line comment. */
function stripLineComment(line: string): string {
  return line.replace(lineCommentPattern, "").trim();
}

/** Whether a stripped comment line begins a list item, or a JSDoc tag inside a block comment. */
function startsListItem(content: string, allowTags: boolean): boolean {
  return listItemPattern.test(content) || (allowTags && jsdocTagPattern.test(content));
}

/** Collect contiguous non-blank `//` lines around `centerLine`, stopping at list item boundaries. */
function lineCommentParagraph(
  read: (line: number) => string | undefined,
  centerLine: number,
  current: string,
): CommentParagraph | undefined {
  const centerText = stripLineComment(current);
  // A bare `//` separates two paragraphs, so do not guess which neighbor the reader meant.
  if (!centerText) return undefined;

  const lines = [centerText];
  let focusIndex = 0;

  if (!startsListItem(centerText, false)) {
    for (let line = centerLine - 1; ; line--) {
      const text = read(line);
      if (text === undefined || !lineCommentPattern.test(text)) break;
      const content = stripLineComment(text);
      if (!content) break;
      lines.unshift(content);
      focusIndex++;
      // Include the opening bullet of a wrapped list item, then stop before earlier items.
      if (startsListItem(content, false)) break;
    }
  }

  for (let line = centerLine + 1; ; line++) {
    const text = read(line);
    if (text === undefined || !lineCommentPattern.test(text)) break;
    const content = stripLineComment(text);
    if (!content || startsListItem(content, false)) break;
    lines.push(content);
  }

  return { lines, focusIndex };
}

/** Whether a line opens a block comment without trailing code after a closing delimiter. */
function isBlockOpener(text: string): boolean {
  return blockOpenPattern.test(text) && (!text.includes("*/") || blockClosePattern.test(text));
}

/** Whether a line opens a multiline block comment that remains open on the next line. */
function opensBlock(text: string): boolean {
  return isBlockOpener(text) && !blockClosePattern.test(text);
}

/** Whether a line closes a multiline block comment rather than carrying an inline comment after code. */
function isBlockCloser(text: string): boolean {
  return blockClosePattern.test(text) && !text.includes("/*");
}

/** Whether a line starts with a JSDoc `*` continuation marker. */
function isBlockStar(text: string, allowStar: boolean): boolean {
  return allowStar && blockStarPattern.test(text);
}

/** Whether a line can precede another line inside the same multiline block comment. */
function continuesFromAbove(text: string | undefined, allowStar: boolean): boolean {
  return Boolean(text && (opensBlock(text) || isBlockStar(text, allowStar)));
}

/** Whether a line can follow another line inside the same multiline block comment. */
function continuesBelow(text: string | undefined, allowStar: boolean): boolean {
  return Boolean(text && (isBlockCloser(text) || isBlockStar(text, allowStar)));
}

/** Whether a line belongs to a block or JSDoc comment, using its immediate neighbors when needed. */
function isBlockCommentAt(
  read: (index: number) => string | undefined,
  index: number,
  text: string,
  allowStar: boolean,
): boolean {
  if (isBlockOpener(text)) return true;
  if (/^\s*\*\/\s*$/.test(text)) return true;
  // A line that has text before `*/` must follow an open block comment. Otherwise, code
  // ending in `*/` or a line after a closed `/** ... */` comment would match.
  if (isBlockCloser(text)) {
    return continuesFromAbove(read(index - 1), allowStar);
  }
  if (!isBlockStar(text, allowStar)) return false;

  // Require an adjacent block-comment marker before treating a leading `*` as JSDoc.
  // Otherwise a wrapped multiplication line like `* quantity;` looks like a comment.
  return (
    continuesFromAbove(read(index - 1), allowStar) || continuesBelow(read(index + 1), allowStar)
  );
}

/** Strip block-comment delimiters and a leading `*` from one line of a block comment. */
function stripBlockCommentLine(line: string, allowStar: boolean): string {
  const opens = isBlockOpener(line);
  const closes = isBlockCloser(line) || (opens && blockClosePattern.test(line));
  let result = line;
  if (opens) result = result.replace(blockOpenPattern, "");
  else if (isBlockStar(result, allowStar)) result = result.replace(blockStarPattern, "");
  if (closes) result = result.replace(blockClosePattern, "");
  return result.trim();
}

/** Collect the current paragraph of a block or JSDoc comment, stopping at bullets and JSDoc tags. */
function blockCommentParagraph(
  read: (line: number) => string | undefined,
  centerLine: number,
  current: string,
  allowStar: boolean,
): CommentParagraph | undefined {
  // Single-line block comments like `/** Summary. */` contain their entire text on one line.
  if (isBlockOpener(current) && blockClosePattern.test(current)) {
    const content = stripBlockCommentLine(current, allowStar);
    return content ? { lines: [content], focusIndex: 0 } : undefined;
  }

  let anchorLine = centerLine;
  let anchor = current;
  let anchorText = stripBlockCommentLine(anchor, allowStar);
  // Hunk navigation often lands on a bare `/**` opener or `*/` closer. Step into the
  // adjacent line inside the same comment so the reader does not have to move off the
  // delimiter. A bare `*` separates paragraphs, so return undefined instead of guessing.
  if (!anchorText) {
    if (opensBlock(anchor)) {
      anchorLine = centerLine + 1;
      const neighbor = read(anchorLine);
      if (!continuesBelow(neighbor, allowStar)) return undefined;
      anchor = neighbor!;
    } else if (isBlockCloser(anchor)) {
      anchorLine = centerLine - 1;
      const neighbor = read(anchorLine);
      if (!continuesFromAbove(neighbor, allowStar)) return undefined;
      anchor = neighbor!;
    } else {
      return undefined;
    }

    anchorText = stripBlockCommentLine(anchor, allowStar);
    if (!anchorText) return undefined;
  }

  const lines = [anchorText];
  let focusIndex = 0;

  if (!isBlockOpener(anchor) && !startsListItem(anchorText, true)) {
    for (let line = anchorLine - 1; ; line--) {
      const text = read(line);
      if (text === undefined || blockClosePattern.test(text)) break;
      if (opensBlock(text)) {
        const content = stripBlockCommentLine(text, allowStar);
        if (content) {
          lines.unshift(content);
          focusIndex++;
        }
        break;
      }
      if (!isBlockStar(text, allowStar)) break;
      const content = stripBlockCommentLine(text, allowStar);
      if (!content) break;
      lines.unshift(content);
      focusIndex++;
      // Include the opening bullet or `@tag` of a wrapped item, then stop before earlier items.
      if (startsListItem(content, true)) break;
    }
  }

  if (!isBlockCloser(anchor)) {
    for (let line = anchorLine + 1; ; line++) {
      const text = read(line);
      if (text === undefined) break;
      if (isBlockCloser(text)) {
        const content = stripBlockCommentLine(text, allowStar);
        if (content && !startsListItem(content, true)) lines.push(content);
        break;
      }
      if (!isBlockStar(text, allowStar)) break;
      const content = stripBlockCommentLine(text, allowStar);
      if (!content || startsListItem(content, true)) break;
      lines.push(content);
    }
  }

  return { lines, focusIndex };
}

/** Return every sentence in `paragraph` that overlaps the focused line's character span. */
function sentencesTouchingFocus(paragraph: CommentParagraph): string {
  const full = paragraph.lines.join(" ");
  // Each earlier line occupies its own length plus the joining space.
  let focusStart = 0;
  for (let i = 0; i < paragraph.focusIndex; i++) {
    focusStart += paragraph.lines[i].length + 1;
  }
  const focusEnd = focusStart + paragraph.lines[paragraph.focusIndex].length;
  return sentenceSpans(full)
    .filter((span) => span.start < focusEnd && span.end > focusStart)
    .map((span) => full.slice(span.start, span.end))
    .join(" ");
}

/** Split unwrapped prose into `[start, end)` sentence ranges. */
function sentenceSpans(text: string): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  let sentenceStart = 0;
  let inCode = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    // Ignore sentence punctuation inside backtick code spans such as `` `a. b` ``.
    if (char === "`") {
      inCode = !inCode;
      continue;
    }
    if (inCode || (char !== "." && char !== "!" && char !== "?")) continue;

    // Treat `..` or `...` as an ellipsis rather than a sentence end.
    if (char === "." && (text[i - 1] === "." || text[i + 1] === ".")) continue;

    let end = i + 1;
    while (end < text.length && closingPunctuation.test(text[end])) end++;
    // Require whitespace after the terminator so `foo.bar` and `1.5` stay whole.
    if (end < text.length && !/\s/.test(text[end])) continue;

    if (char === ".") {
      const fragment = text.slice(sentenceStart, i + 1);
      // Keep numbered list markers (`1. `) and abbreviations (`I.e.`) attached to their sentence.
      if (/^\d+\.$/.test(fragment) || abbreviationPattern.test(fragment)) continue;
    }

    spans.push({ start: sentenceStart, end });
    let next = end;
    while (next < text.length && /\s/.test(text[next])) next++;
    sentenceStart = next;
    // The loop increments `i`, so position it one index before the next sentence's first character.
    i = next - 1;
  }

  if (sentenceStart < text.length) spans.push({ start: sentenceStart, end: text.length });
  return spans;
}

/** Join consecutive non-blank lines into paragraphs separated by a blank line. */
function unwrapParagraphs(lines: string[]): string {
  const paragraphs: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (line) current.push(line);
    else if (current.length) {
      paragraphs.push(current.join(" "));
      current = [];
    }
  }
  if (current.length) paragraphs.push(current.join(" "));
  return paragraphs.join("\n\n");
}
