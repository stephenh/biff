import { diffArrays, diffChars, type ArrayChange } from "diff";
import { normalizeIndentation } from "../../shared/diffs/hunkIdentity";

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
 * A removed line has nowhere to put its strike. In that case even highlighting a separate
 * typo could mislead the reader into overlooking a removed guard. Reject the whole comparison.
 */
export function approvalEdits(before: string[], after: string[]): ApprovalEdit[] {
  // These limits favour small edits. Skip minified lines over 500 columns and give the line
  // diff at most 10 ms and 40 insertions or deletions (20 replaced lines).
  if ([...before, ...after].some((line) => line.length > 500)) return [];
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

    // A replacement is a removal followed by additions. I.e. -2,+1 would silently
    // lose one approved row, so we need at least as many new lines as old ones.
    const next = parts[++index];
    if (!next?.added || next.count < part.count) return [];
    const replacement = replacementEdits(part.value, after, offset, next.count);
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
