import { diffArrays, diffChars, diffWords, type ArrayChange } from "diff";
import { normalizeIndentation } from "../../shared/diffs/hunkIdentity";
import { commentPrefix, isProse } from "../../shared/reviews/logicalHunkObservations";

/**
 * One line added or edited since approval. A hunk can have several `ApprovalEdit` entries.
 *
 * Changing `set(1, 2)` to `set(3, 4)` produces one entry with two character edits.
 * Unchanged lines have no entry.
 */
export interface ApprovalEdit {
  /** Zero-based offset among the current hunk's additions. */
  offset: number;
  /** Omit changes when the entire line is new. */
  changes?: CharacterEdit[];
}

interface CharacterEdit {
  start: number;
  end: number;
  removed: string;
}

/**
 * Show the differences from the approved additions, or leave the entire hunk alone.
 *
 * A removed code line has nowhere to put its strike. In that case even highlighting a separate
 * typo could mislead the reader into overlooking a removed guard. Reject the whole comparison.
 * Prose can rewrap, so compare its words before assigning each edit to a displayed line.
 */
export function approvalEdits(before: string[], after: string[], path: string): ApprovalEdit[] {
  // Skip minified lines over 500 columns.
  if ([...before, ...after].some((line) => line.length > 500)) return [];
  const prose = proseEdits(before, after, 0, path);
  if (prose) return prose;
  // Give the line diff at most 10 ms and 40 insertions or deletions (20 replaced lines).
  const parts = diffArrays(before.map(normalizeIndentation), after.map(normalizeIndentation), {
    maxEditLength: 40,
    timeout: 10,
  });
  if (!parts) return [];

  const edits: ApprovalEdit[] = [];
  let offset = 0;
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index];
    if (!part.removed) {
      if (part.added) {
        for (let line = 0; line < part.count; line++) edits.push({ offset: offset + line });
      }
      offset += part.count;
      continue;
    }

    // A replacement is a removal followed by additions.
    const next = parts[++index];
    if (!next?.added) return [];
    // A paragraph can also be part of a larger code hunk, e.g. a field description.
    // Skip a second word diff if we already tried the whole hunk above.
    const paragraph =
      parts.length > 2
        ? proseEdits(part.value, after.slice(offset, offset + next.count), offset, path)
        : undefined;
    const replacement = paragraph ?? replacementEdits(part.value, after, offset, next.count);
    if (!replacement) return [];
    edits.push(...replacement);
    offset += next.count;
  }
  return edits;
}

/**
 * When both runs have the same number of lines, pair them in order.
 *
 * With extra lines, accept only one old line and one plausible match.
 * I.e. for -1,+2, either new line might be the edit. If both resemble the old line,
 * we can't tell which one to mark as a new row.
 */
function replacementEdits(old: string[], after: string[], start: number, count: number) {
  // I.e. -2,+1 would silently lose one approved row.
  if (count < old.length) return;
  const hasInsertions = count > old.length;
  if (hasInsertions && old.length !== 1) return;

  const edits: ApprovalEdit[] = [];
  let paired = 0;
  for (let i = 0; i < count; i++) {
    const offset = start + i;
    const changes = characterEdits(hasInsertions ? old[0] : old[i], after[offset], hasInsertions);
    if (changes) {
      if (hasInsertions && paired) return;
      paired++;
      edits.push({ offset, changes });
    } else {
      if (!hasInsertions) return;
      edits.push({ offset });
    }
  }
  if (paired === old.length) return edits;
}

/**
 * Compare a paragraph as one string, then split its highlights across the current rows.
 *
 * `diffWords` ignores whitespace when matching but returns the current spelling and spacing.
 * I.e. "made of the same white\nslab" → "in the same white slab" strikes "made of" and highlights "in".
 * Join both versions with spaces so a wrap after a changed word doesn't add a
 * trailing space to its strike. A space takes the same column as the newline.
 */
function proseEdits(
  before: string[],
  after: string[],
  start: number,
  path: string,
): ApprovalEdit[] | undefined {
  // Look for the same leading `//` or `*` in both versions.
  // Skip Markdown, where `*` can start a list item.
  const prefix = /\.(?:mdx?|markdown)$/i.test(path)
    ? undefined
    : commentPrefix([...before, ...after]);
  if (prefix) {
    // Remove the old prefixes so Biff strikes out `small gray`, not `small // gray`.
    before = before.map((line) => line.replace(prefix, ""));
    // Replace current prefixes with spaces so highlights stay aligned with the displayed text.
    after = after.map((line) => line.replace(prefix, (match) => " ".repeat(match.length)));
  }
  if (!isProse(before) || !isProse(after)) return;
  // The hunk may end with a blank separator. A deleted last sentence belongs on the preceding row.
  const current = after.join(" ").trimEnd();
  // Bound work to 80 token edits (up to 40 replacements), regardless of wrapping.
  const parts = diffWords(before.join(" ").trimEnd(), current, { maxEditLength: 80, timeout: 10 });
  if (!parts) return;
  let shared = 0;
  let changed = 0;
  for (const part of parts) {
    const words = part.value.match(/\p{L}+/gu)?.length ?? 0;
    if (part.added || part.removed) changed += words;
    else shared += words;
  }
  // Keep at least four words and half the words across both versions. Count a shared word
  // twice because it appears on both sides. I.e. 5 shared words can support 10 insertions.
  if (shared < 4 || 2 * shared < changed) return;

  const changes: CharacterEdit[] = [];
  let position = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part.added && !part.removed) {
      position += part.value.length;
      continue;
    }
    // A replacement has two parts but occupies only the new phrase's columns.
    const removed = part.removed ? part.value : "";
    let added = part.added ? part.value : "";
    if (part.removed && parts[i + 1]?.added) added = parts[++i].value;
    changes.push(refineEdit(removed, added, position));
    position += added.length;
  }
  return editsByRow(after, start, changes);
}

/**
 * Convert paragraph offsets to columns on the mounted rows, skipping indentation.
 *
 * I.e. in "red\n  blue", row 0 ends at 3 and row 1 starts at 4. A replacement
 * spanning [0,10) highlights [0,3) and [2,6), with a single strike before "red".
 */
function editsByRow(lines: string[], offset: number, changes: CharacterEdit[]): ApprovalEdit[] {
  const edits: ApprovalEdit[] = [];
  let rowStart = 0;
  let index = 0;
  for (const line of lines) {
    const rowEnd = rowStart + line.length;
    const indent = line.length - line.trimStart().length;
    const spans: CharacterEdit[] = [];
    while (index < changes.length && changes[index].start <= rowEnd) {
      const change = changes[index];
      const start = Math.max(indent, change.start - rowStart);
      const end = Math.min(change.end, rowEnd) - rowStart;
      const removed = change.start >= rowStart ? change.removed : "";
      if (end > start || removed) spans.push({ start, end: Math.max(start, end), removed });
      // Finish a wrapped phrase on the next row before advancing to the next change.
      if (change.end > rowEnd) break;
      index++;
    }
    if (spans.length) edits.push({ offset, changes: spans });
    rowStart = rowEnd + 1;
    offset++;
  }
  return edits;
}

/**
 * Align whole words and symbols before refining individual replacements.
 *
 * `hasCompetingLines` means `replacementEdits` is choosing which of several new lines
 * replaced one approved line. Keep the stricter character limit so an insertion won't
 * look like a second match. I.e. for `retries: 3,`, return edits for `retries: 5,`
 * and `undefined` for `backoff: true,`. The latter is a new line.
 *
 * When lines already pair by position, we can relax the limit for a rename that
 * changes most of a short line.
 *
 * Return ranges in current DOM columns. I.e. `x = 10` to `x = 5` strikes "10" at column 4
 * and highlights [4,5). A pure deletion has an empty range where the old text belongs.
 */
function characterEdits(old: string, line: string, hasCompetingLines: boolean) {
  const current = normalizeIndentation(line);
  // Replacing a token or a character costs two edits. Cap both comparisons at 16 replacements.
  const limit = 32;
  const parts = diffArrays(tokens(old), tokens(current), { maxEditLength: limit });
  if (!parts) return;

  // A typo and a full rename can both replace one token. Count character edits to reject large rewrites.
  // Don't display that diff: matching the `p`, `a` and `t` in `Repaint` → `Update` would split
  // one word replacement into four fragments.
  //
  // By default, allow two edits per three columns of the longer line.
  // I.e. at 12 columns, allow eight insertions or deletions, or four replacements.
  const columns = Math.max(old.length, current.length);
  let maxEditLength = Math.min(limit, Math.floor((columns * 2) / 3));

  // A readable rename can change most of a short line. Allow it up to the full 32 edits
  // only when we already know which lines correspond. Otherwise an unrelated insertion
  // could look like a second plausible replacement. At 48 columns the limit is already 32.
  if (!hasCompetingLines && maxEditLength < limit && canRelaxCharacterLimit(parts)) {
    maxEditLength = limit;
  }
  if (!diffChars(old, current, { maxEditLength })) return;

  // Restore the current indentation. I.e. two leading spaces put the first token at column 2.
  let column = line.length - current.length;
  const edits: CharacterEdit[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part.added && !part.removed) {
      // DOM columns count UTF-16 units, so one emoji can advance the column by two.
      column += part.value.join("").length;
      continue;
    }

    // A replacement is one removal followed by one addition. Pair equal token counts
    // in order so each part of a camelCase identifier can have its own edit.
    let removed = part.removed ? part.value : [];
    let added = part.added ? part.value : [];
    if (part.removed && parts[i + 1]?.added) added = parts[++i].value;
    if (removed.length !== added.length) {
      // Treat an unmatched run as one phrase. I.e. `username` → `user_name` is one
      // character insertion even though the underscore splits the word into three tokens.
      removed = [removed.join("")];
      added = [added.join("")];
    }
    for (let j = 0; j < added.length; j++) {
      edits.push(refineEdit(removed[j], added[j], column));
      column += added[j].length;
    }
  }
  return edits;
}

/**
 * Allow a larger character edit when the line swaps one token or keeps at least two words.
 *
 * I.e. `Repaint` → `Update` needs seven character edits, above the default limit of four.
 * It qualifies as one swap. Changing `Repaint the window it already mounted.` to
 * `Update the mounted rows.` keeps `the` and `mounted`. Shared punctuation alone
 * (e.g. the `();` in two unrelated statements) doesn't qualify.
 *
 * Returning false keeps the default limit. I.e. `const foo = 1;` → `const bar = 2;`
 * swaps two tokens but needs only eight character edits, within the default limit of nine.
 */
function canRelaxCharacterLimit(parts: ArrayChange<string>[]) {
  let sharedWords = 0;
  let changedTokens = 0;
  let hasReplacement = false;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part.added || part.removed) {
      changedTokens += part.count;
      // `diffArrays` represents a replacement as a removal immediately followed by an addition.
      if (part.removed && parts[i + 1]?.added) hasReplacement = true;
    } else {
      for (const token of part.value) if (/\p{L}/u.test(token)) sharedWords++;
      if (sharedWords >= 2) return true;
    }
  }
  // One swap counts twice: remove `Repaint` and add `Update`. Two insertions also
  // change two tokens, but they don't replace anything.
  return hasReplacement && changedTokens === 2;
}

/**
 * Preserve whitespace and split identifiers at underscores, case changes and digits.
 *
 * I.e. `loadHTTPServer` becomes `load`, `HTTP`, `Server`. Treat `===` as a single
 * operator so changing it to `!==` replaces the first `=` rather than deleting the last.
 */
function tokens(line: string) {
  return (
    line.match(
      /\p{Lu}+(?=\p{Lu}\p{Ll})|\p{Lu}?[\p{Ll}\p{M}]+|\p{Lu}+|[\p{L}\p{M}]+|\p{N}+|[<>=!&|?+*%^~/-]+|\s+|./gu,
    ) ?? []
  );
}

/**
 * Show at most one changed span per token or phrase. Never weave together matching interior letters.
 *
 * Prefer the prefix when letters repeat: `mesage` → `message` adds the second `s`.
 * Compare code points so a partial match never splits an emoji's surrogate pair.
 */
function refineEdit(before: string, after: string, column: number): CharacterEdit {
  const whole = { start: column, end: column + after.length, removed: before };
  if (!before || !after) return whole;

  const a = [...before];
  const b = [...after];
  const shorter = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < shorter && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < shorter - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix])
    suffix++;

  // Show a single-character fix or preserve a prefix covering at least half the longer word.
  // I.e. `retries` → `retry` keeps `retr`, but `enabled` → `disabled` shares only a suffix.
  const longer = Math.max(a.length, b.length);
  if (longer - prefix - suffix > 1 && prefix * 2 < longer) return whole;
  const start = column + b.slice(0, prefix).join("").length;
  const end = column + b.slice(0, b.length - suffix).join("").length;
  return { start, end, removed: a.slice(prefix, a.length - suffix).join("") };
}
